import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import fc from "fast-check";

import {
  AiClassifierService,
  type ExtractableField,
} from "@/common/ai/ai-classifier.service";
import type { ProviderEventLogger } from "@/common/events/provider.logger";
import type { UsageMeterService } from "@/modules/usage/usage-meter.service";

import { RUNS, plainPhrase } from "./arbitraries";

/**
 * Properties for AiClassifierService: how much of the transcript each call
 * sends, and that nothing the model returns is trusted beyond its schema.
 * `fetch` is replaced per run; no network.
 */

interface SentBody {
  messages: Array<{ role: string; content: string }>;
  response_format: { json_schema: { schema: Record<string, unknown> } };
}

function makeService(apiKey: string | null = "test-key") {
  return new AiClassifierService(
    {
      get: (key: string) =>
        key === "OPENAI_API_KEY" ? (apiKey ?? undefined) : undefined,
    } as unknown as ConfigService,
    { log: jest.fn() } as unknown as ProviderEventLogger,
    { record: jest.fn() } as unknown as UsageMeterService,
  );
}

/** Replaces fetch with a model that answers `content`; returns the spy. */
function modelAnswers(content: unknown, status = 200) {
  const spy = jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify({ error: { message: "no" } })),
    json: () =>
      Promise.resolve({
        choices: [
          {
            message: {
              content:
                typeof content === "string" ? content : JSON.stringify(content),
            },
          },
        ],
      }),
  });
  global.fetch = spy as unknown as typeof fetch;
  return spy;
}

const sentBody = (spy: jest.Mock): SentBody =>
  JSON.parse((spy.mock.calls[0]![1] as { body: string }).body) as SentBody;

const userMessage = (spy: jest.Mock): string =>
  sentBody(spy).messages.find((m) => m.role === "user")!.content;

const FIELDS: ExtractableField[] = [
  { key: "email", label: "Email", jsonType: "string" },
  { key: "age", label: "Age", jsonType: "number" },
  { key: "opted", label: "Opted in", jsonType: "boolean" },
  { key: "note", label: "Note", jsonType: "string", description: "anything" },
];

/** A labelled transcript of about `length` characters with a unique opening line. */
const transcriptOf = (length: number, opening: string) =>
  `[USER]: ${opening}\n` +
  "[ASSISTANT]: thanks, anything else?\n".repeat(Math.ceil(length / 36));

describe("AiClassifierService (properties)", () => {
  let originalFetch: typeof fetch;

  beforeAll(() => {
    originalFetch = global.fetch;
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    global.fetch = originalFetch;
    Logger.overrideLogger(["log", "error", "warn"]);
  });

  it("[fix f7aa019] extraction reads the whole transcript it is given, however long, starting from the first message", async () => {
    const service = makeService();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30_000 }),
        fc.uuid(),
        async (length, opening) => {
          const transcript = transcriptOf(
            length,
            `my email is ${opening}@x.com`,
          );
          const spy = modelAnswers({});
          await service.extractFields(transcript, FIELDS);
          const sent = userMessage(spy);
          expect(sent.endsWith(`Transcript:\n${transcript}`)).toBe(true);
          expect(sent).toContain(`my email is ${opening}@x.com`);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] categorisation and language detection send only the most recent 6,000 / 2,000 characters", async () => {
    const service = makeService();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 15_000 }),
        fc.uuid(),
        async (length, marker) => {
          const transcript = `${transcriptOf(length, "hello")}[USER]: last ${marker}`;

          const categorize = modelAnswers({
            category: "NONE",
            confidence: "high",
          });
          await service.categorize(transcript, ["Billing", "Support"]);
          const sentTranscript =
            userMessage(categorize).split("Transcript:\n")[1]!;
          expect(sentTranscript).toBe(transcript.slice(-6000));
          expect(sentTranscript.endsWith(marker)).toBe(true);

          const language = modelAnswers({ language: "und" });
          await service.detectLanguage(transcript, ["en", "hi"]);
          expect(userMessage(language)).toBe(transcript.slice(-2000));
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] a category is returned only if it is on the caller's list, the model was not guessing, and it is not NONE", async () => {
    const service = makeService();
    const categories = fc.uniqueArray(
      fc.constantFrom("Billing", "Support", "Sales", "Refund", "बिक्री"),
      { minLength: 1, maxLength: 5 },
    );
    await fc.assert(
      fc.asyncProperty(
        categories,
        fc.oneof(
          fc.constantFrom("Billing", "Support", "Sales", "NONE", "billing", ""),
          fc.string({ maxLength: 12 }),
        ),
        fc.constantFrom("high", "medium", "low"),
        async (allowed, picked, confidence) => {
          modelAnswers({ category: picked, confidence });
          const result = await service.categorize("[USER]: hi there", allowed);
          const expected =
            picked !== "NONE" &&
            confidence !== "low" &&
            (allowed as string[]).includes(picked)
              ? picked
              : null;
          expect(result).toBe(expected);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the category enum sent to the model is exactly the caller's list plus NONE", async () => {
    const service = makeService();
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(plainPhrase, { minLength: 1, maxLength: 6 }),
        async (allowed) => {
          const spy = modelAnswers({ category: "NONE", confidence: "high" });
          await service.categorize("[USER]: hi", allowed);
          const schema = sentBody(spy).response_format.json_schema.schema as {
            properties: { category: { enum: string[] } };
          };
          expect(schema.properties.category.enum).toEqual([...allowed, "NONE"]);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a detected language is one of the allowed codes, 'other', or null: never anything else the model says", async () => {
    const service = makeService();
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.constantFrom("en", "hi", "hinglish", "mr", "ta"), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.oneof(
          fc.constantFrom("en", "hi", "hinglish", "other", "und", "fr", ""),
          fc.string({ maxLength: 6 }),
        ),
        async (allowed, said) => {
          modelAnswers({ language: said });
          const result = await service.detectLanguage(
            "[USER]: namaste",
            allowed,
          );
          const expected =
            said === "und"
              ? null
              : said === "other"
                ? "other"
                : (allowed as string[]).includes(said)
                  ? said
                  : null;
          expect(result).toBe(expected);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] extracted values: only requested keys, only the declared type, strings trimmed, and never a 'no value' word", async () => {
    const service = makeService();
    const sentinel = fc
      .tuple(
        fc.constantFrom(
          "null",
          "none",
          "n/a",
          "na",
          "nil",
          "undefined",
          "unknown",
          "not provided",
          "not given",
          "-",
          "—",
          "",
        ),
        fc.constantFrom("", " ", "\t", "  \n"),
        fc.boolean(),
      )
      .map(
        ([word, pad, upper]) =>
          `${pad}${upper ? word.toUpperCase() : word}${pad}`,
      );
    const modelValue = fc.oneof(
      sentinel,
      plainPhrase.map((p) => ` ${p} `),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.integer(), { maxLength: 2 }),
      fc.record({ nested: fc.string() }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          fc.constantFrom(
            "email",
            "age",
            "opted",
            "note",
            "extra",
            "__proto__",
          ),
          modelValue,
        ),
        async (answer) => {
          modelAnswers(JSON.stringify(answer));
          const result = await service.extractFields("[USER]: hi", FIELDS);
          expect(result).not.toBeNull();
          const typeOf = new Map(FIELDS.map((f) => [f.key, f.jsonType]));
          for (const [key, value] of Object.entries(result!)) {
            expect(typeOf.has(key)).toBe(true);
            expect(typeof value).toBe(typeOf.get(key));
            if (typeof value === "string") {
              expect(value).toBe(value.trim());
              expect(value).not.toBe("");
              expect([
                "null",
                "none",
                "n/a",
                "na",
                "nil",
                "undefined",
                "unknown",
                "not provided",
                "not given",
                "-",
                "—",
              ]).not.toContain(value.toLowerCase());
            }
          }
          // Nothing of the right type is lost either.
          for (const f of FIELDS) {
            const given = (answer as Record<string, unknown>)[f.key];
            if (
              Object.prototype.hasOwnProperty.call(answer, f.key) &&
              (f.jsonType === "number" || f.jsonType === "boolean") &&
              typeof given === f.jsonType
            ) {
              expect(result![f.key]).toBe(given);
            }
          }
        },
      ),
      RUNS,
    );
  });

  it("[invariant] any provider failure gives null and never throws: bad status, non-JSON content, refusal, network error", async () => {
    const service = makeService();
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc
            .integer({ min: 300, max: 599 })
            .map((status) => ({ kind: "status" as const, status })),
          fc
            .string({ maxLength: 20 })
            .filter((s) => {
              try {
                JSON.parse(s);
                return false;
              } catch {
                return true;
              }
            })
            .map((text) => ({ kind: "garbage" as const, text })),
          fc.constant({ kind: "network" as const }),
          fc.constant({ kind: "refusal" as const }),
        ),
        async (failure) => {
          if (failure.kind === "status") {
            modelAnswers({}, failure.status);
          } else if (failure.kind === "garbage") {
            modelAnswers(failure.text || "{");
          } else if (failure.kind === "network") {
            global.fetch = jest
              .fn()
              .mockRejectedValue(
                new Error("socket hang up"),
              ) as unknown as typeof fetch;
          } else {
            global.fetch = jest.fn().mockResolvedValue({
              ok: true,
              status: 200,
              json: () =>
                Promise.resolve({
                  choices: [{ message: { refusal: "cannot help" } }],
                }),
            }) as unknown as typeof fetch;
          }
          expect(await service.extractFields("[USER]: hi", FIELDS)).toBeNull();
          expect(await service.categorize("[USER]: hi", ["A"])).toBeNull();
          expect(await service.detectLanguage("[USER]: hi", ["en"])).toBeNull();
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] with no API key, or nothing to classify, no request is ever made", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("no-key", "blank-transcript", "empty-list"),
        fc.constantFrom("", " ", "\n\t "),
        async (reason, blank) => {
          const spy = modelAnswers({ category: "A", confidence: "high" });
          const service = makeService(reason === "no-key" ? null : "k");
          const transcript =
            reason === "blank-transcript" ? blank : "[USER]: hi";
          const list = reason === "empty-list" ? [] : ["A"];
          const fields = reason === "empty-list" ? [] : FIELDS;
          expect(await service.categorize(transcript, list)).toBeNull();
          expect(await service.detectLanguage(transcript, list)).toBeNull();
          expect(await service.extractFields(transcript, fields)).toBeNull();
          expect(spy).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 30 },
    );
  });
});
