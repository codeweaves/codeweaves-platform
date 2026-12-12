import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import fc from "fast-check";

import type { AiClassifierService } from "@/common/ai/ai-classifier.service";
import type { CryptoService } from "@/common/crypto/crypto.service";
import type { InternalEventLogger } from "@/common/events/internal.logger";
import type { HeartbeatService } from "@/modules/monitoring/heartbeat.service";
import { PiiDetectionService } from "@/modules/pii/pii-detection.service";
import { PiiTokenizerService } from "@/modules/pii/pii-tokenizer.service";
import {
  DataExtractionService,
  personName,
} from "@/services/data-extraction.service";
import type { PrismaService } from "@/services/prisma.service";

import {
  RUNS,
  asciiDigitsOf,
  bankAccount,
  email,
  pan,
  phone,
  plainPhrase,
} from "./arbitraries";

/**
 * Properties for DataExtractionService.extractForSession, driven through its
 * public surface: what the extractor model is shown (the transcript) and what
 * is stored afterwards. Prisma, the model and crypto are in-memory stubs.
 */

interface StoredMessage {
  role: string;
  content: string;
  pageUrl: string | null;
}
interface Field {
  key: string;
  label: string;
  type: string;
  description: string | null;
}

const DEFAULT_FIELDS: Field[] = [
  { key: "email", label: "Email", type: "EMAIL", description: null },
  { key: "phone", label: "Phone", type: "PHONE", description: null },
  { key: "name", label: "Name", type: "NAME", description: null },
  { key: "note", label: "Note", type: "TEXT", description: null },
];

function makeHarness(options: {
  messages: StoredMessage[];
  fields?: Field[];
  modelReturns: Record<string, string | number | boolean> | null;
  existing?: Record<string, unknown> | null;
  vault?: PiiTokenizerService;
}) {
  const findUnique = jest.fn().mockResolvedValue({
    agentId: "agent-1",
    agent: {
      organizationId: "org-1",
      capturePageUrl: false,
      dataFields: options.fields ?? DEFAULT_FIELDS,
    },
    messages: options.messages,
    collectedData: options.existing
      ? { data: options.existing, pageUrl: null }
      : null,
  });
  const upsert = jest.fn().mockResolvedValue({});
  const extractFields = jest.fn().mockResolvedValue(options.modelReturns);
  const passthroughVault = {
    forSession: jest
      .fn()
      .mockResolvedValue({ detokenize: (s: string) => s, hasTokens: false }),
  };
  const service = new DataExtractionService(
    {
      chatSession: { findUnique },
      collectedData: { upsert },
    } as unknown as PrismaService,
    { extractFields } as unknown as AiClassifierService,
    { get: () => undefined } as unknown as ConfigService,
    {
      logStarted: jest.fn(),
      logCompleted: jest.fn(),
      logFailed: jest.fn(),
    } as unknown as InternalEventLogger,
    {
      encryptFieldValues: (d: Record<string, unknown>) => d,
      decryptFieldValues: (d: Record<string, unknown> | null | undefined) => ({
        ...(d ?? {}),
      }),
    } as unknown as CryptoService,
    (options.vault ?? passthroughVault) as unknown as PiiTokenizerService,
    { ping: jest.fn() } as unknown as HeartbeatService,
  );
  return {
    service,
    extractFields,
    upsert,
    transcript: () => extractFields.mock.calls[0]?.[0] as string | undefined,
    stored: () =>
      upsert.mock.calls[0]?.[0] as
        { create: { data: Record<string, unknown> } } | undefined,
  };
}

const contact = fc.oneof(email, phone);

/** Characters of a contact detail that would let a reader reconstruct it. */
const leaks = (transcriptLine: string, detail: string): boolean =>
  detail.includes("@")
    ? transcriptLine.includes(detail)
    : asciiDigitsOf(transcriptLine).includes(asciiDigitsOf(detail));

beforeAll(() => {
  // The service logs a line per captured conversation; keep the run quiet.
  Logger.overrideLogger(false);
});
afterAll(() => {
  Logger.overrideLogger(["log", "error", "warn"]);
});

describe("DataExtractionService transcript (properties)", () => {
  it("[fix 092b907] no email or phone from the business's side reaches the extractor; the visitor's own are kept as typed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            role: fc.constantFrom("USER", "ASSISTANT", "HUMAN_AGENT"),
            words: plainPhrase,
            detail: contact,
          }),
          { minLength: 1, maxLength: 6 },
        ),
        plainPhrase,
        async (turns, opening) => {
          const messages: StoredMessage[] = [
            { role: "USER", content: opening, pageUrl: null },
            ...turns.map((t) => ({
              role: t.role,
              content: `${t.words} ${t.detail} ok`,
              pageUrl: null,
            })),
          ];
          const h = makeHarness({ messages, modelReturns: {} });
          await h.service.extractForSession("session-1");

          const lines = h.transcript()!.split("\n");
          expect(lines).toHaveLength(messages.length);
          expect(lines[0]).toBe(`[USER]: ${opening}`);
          turns.forEach((t, i) => {
            const line = lines[i + 1]!;
            if (t.role === "USER") {
              expect(line).toBe(`[USER]: ${t.words} ${t.detail} ok`);
            } else {
              expect(line).toBe(`[ASSISTANT]: ${t.words} [removed] ok`);
              expect(leaks(line, t.detail)).toBe(false);
            }
          });
        },
      ),
      RUNS,
    );
  });

  it("[fix 3119405] a human teammate is the business's side: labelled [ASSISTANT], scrubbed, and the visitor's handover messages are read", async () => {
    await fc.assert(
      fc.asyncProperty(
        plainPhrase,
        contact,
        contact,
        async (words, teammateContact, visitorContact) => {
          fc.pre(!leaks(visitorContact, teammateContact));
          const messages: StoredMessage[] = [
            { role: "USER", content: "I want a human", pageUrl: null },
            {
              role: "SYSTEM",
              content: "Visitor asked for a human",
              pageUrl: null,
            },
            {
              role: "HUMAN_AGENT",
              content: `${words} reach me on ${teammateContact}`,
              pageUrl: null,
            },
            {
              role: "USER",
              content: `mine is ${visitorContact}`,
              pageUrl: null,
            },
          ];
          const h = makeHarness({ messages, modelReturns: {} });
          await h.service.extractForSession("session-1");

          const transcript = h.transcript()!;
          expect(transcript).not.toContain("HUMAN_AGENT");
          expect(transcript.split("\n")).toEqual([
            "[USER]: I want a human",
            `[ASSISTANT]: ${words} reach me on [removed]`,
            `[USER]: mine is ${visitorContact}`,
          ]);
          expect(leaks(transcript.split("\n")[1]!, teammateContact)).toBe(
            false,
          );
        },
      ),
      RUNS,
    );
  });

  it("[invariant] event lines (SYSTEM) are never shown to the extractor, wherever they sit", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            role: fc.constantFrom("USER", "ASSISTANT", "HUMAN_AGENT", "SYSTEM"),
            content: plainPhrase,
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (turns) => {
          const messages = [
            { role: "USER", content: "hello", pageUrl: null },
            ...turns.map((t, i) => ({
              role: t.role,
              content: `${t.content} #${t.role === "SYSTEM" ? "EVENT" : "TALK"}${i}`,
              pageUrl: null,
            })),
          ];
          const h = makeHarness({ messages, modelReturns: {} });
          await h.service.extractForSession("session-1");
          const transcript = h.transcript()!;
          expect(transcript).not.toContain("#EVENT");
          expect(transcript.split("\n")).toHaveLength(
            messages.filter((m) => m.role !== "SYSTEM").length,
          );
          for (const line of transcript.split("\n")) {
            expect(line).toMatch(/^\[(USER|ASSISTANT)\]: /);
          }
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the transcript is whole up to 24,000 characters, and beyond that it is exactly the most recent 24,000", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 9000 }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (lengths) => {
          const messages = lengths.map((n, i) => ({
            role: i % 2 === 0 ? "USER" : "ASSISTANT",
            // Words, not one unbroken run: the email pattern backtracks
            // quadratically on thousands of letters with no space.
            content: `${String.fromCharCode(97 + i)}b `.repeat(n).slice(0, n),
            pageUrl: null,
          }));
          const full = messages
            .map(
              (m) =>
                `[${m.role === "USER" ? "USER" : "ASSISTANT"}]: ${m.content}`,
            )
            .join("\n");
          const h = makeHarness({ messages, modelReturns: {} });
          await h.service.extractForSession("session-1");
          const transcript = h.transcript()!;
          expect(transcript.length).toBeLessThanOrEqual(24_000);
          expect(transcript).toBe(full.slice(-24_000));
          if (full.length <= 24_000) expect(transcript).toBe(full);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] the model is never called (no spend) when there are no fields or no visitor message", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            role: fc.constantFrom("ASSISTANT", "HUMAN_AGENT", "SYSTEM"),
            content: plainPhrase,
            pageUrl: fc.constant(null),
          }),
          { maxLength: 5 },
        ),
        fc.boolean(),
        async (businessOnly, noFields) => {
          const h = makeHarness({
            messages: noFields
              ? [
                  { role: "USER", content: "hi", pageUrl: null },
                  ...businessOnly,
                ]
              : businessOnly,
            fields: noFields ? [] : DEFAULT_FIELDS,
            modelReturns: { email: "a@b.com" },
          });
          expect(await h.service.extractForSession("session-1")).toBe("empty");
          expect(h.extractFields).not.toHaveBeenCalled();
          expect(h.upsert).not.toHaveBeenCalled();
        },
      ),
      RUNS,
    );
  });
});

describe("DataExtractionService stored values (properties)", () => {
  const visitor: StoredMessage[] = [
    { role: "USER", content: "hello there", pageUrl: null },
  ];
  const markerCasing = fc.constantFrom(
    "[removed]",
    "[REMOVED]",
    "[Removed]",
    "[reMoved]",
  );

  it("[fix d043c53] the [removed] marker is never stored, in any casing, alone or inside a value", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.oneof(markerCasing, plainPhrase, fc.constant(" ")), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.array(markerCasing, { minLength: 1, maxLength: 3 }),
        async (mixedParts, onlyMarkers) => {
          const mixed = mixedParts.join("");
          const h = makeHarness({
            messages: visitor,
            modelReturns: {
              note: mixed,
              email: onlyMarkers.join(" "),
              phone: "98765 43210",
            },
          });
          const outcome = await h.service.extractForSession("session-1");
          expect(outcome).toBe("captured");
          const data = h.stored()!.create.data;
          expect(JSON.stringify(data)).not.toMatch(/\[removed\]/i);
          // A value that was nothing but markers is not stored as "".
          expect(data).not.toHaveProperty("email");
          expect(data.phone).toBe("98765 43210");
          const expectedNote = mixed.replace(/\[removed\]/gi, "").trim();
          if (expectedNote === "") expect(data).not.toHaveProperty("note");
          else expect(data.note).toBe(expectedNote);
        },
      ),
      RUNS,
    );
  });

  it("[fix d043c53] when every returned value is only the marker, nothing is written at all", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          fc.constantFrom("email", "phone", "note"),
          fc
            .array(markerCasing, { minLength: 1, maxLength: 3 })
            .map((m) => ` ${m.join(" ")} `),
          { minKeys: 1 },
        ),
        async (modelReturns) => {
          const h = makeHarness({ messages: visitor, modelReturns });
          expect(await h.service.extractForSession("session-1")).toBe("empty");
          expect(h.upsert).not.toHaveBeenCalled();
        },
      ),
      RUNS,
    );
  });

  it.failing(
    "[counterexample] a marker nested inside a marker is stored after one removal pass",
    () => {
      // Expected: no "[removed]" in a stored value. Actual: "[rem[removed]oved]"
      // loses its inner marker and what is left reads "[removed]". Only a
      // visitor typing this on purpose can produce it; nothing leaks.
      const h = makeHarness({
        messages: visitor,
        modelReturns: { note: "[rem[removed]oved]" },
      });
      return h.service.extractForSession("session-1").then(() => {
        expect(JSON.stringify(h.stored()?.create.data ?? {})).not.toMatch(
          /\[removed\]/i,
        );
      });
    },
  );

  it("[fix 18b67e8] the extractor only ever sees vault placeholders; the stored value is the real one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          pan.map((value) => ({ value, said: `my PAN is ${value}` })),
          bankAccount.map((value) => ({
            value,
            said: `my bank account is ${value}`,
          })),
        ),
        plainPhrase,
        async ({ value, said }, botReply) => {
          const rows: Array<Record<string, string>> = [];
          const vault = new PiiTokenizerService(
            {
              piiToken: {
                findMany: () => Promise.resolve(rows),
                createMany: (a: { data: Array<Record<string, string>> }) => {
                  rows.push(...a.data);
                  return Promise.resolve({ count: a.data.length });
                },
              },
            } as unknown as PrismaService,
            {
              hmacKey: () => Buffer.from("k"),
              encrypt: (s: string) => s,
              decrypt: (s: string) => s,
            } as unknown as CryptoService,
            new PiiDetectionService(),
          );
          // What ingestion stores: the visitor's message with the value vaulted.
          const storedContent = await vault.redactForStorage(
            "org-1",
            "session-1",
            said,
          );
          // An account number that passes a card checksum is destroyed, not
          // vaulted; this property is about vaulted values.
          const token = /\[[A-Z_]+_\d+\]/.exec(storedContent)?.[0];
          fc.pre(token !== undefined && !storedContent.includes(value));

          const h = makeHarness({
            messages: [
              { role: "USER", content: storedContent, pageUrl: null },
              { role: "ASSISTANT", content: botReply, pageUrl: null },
            ],
            fields: [
              {
                key: "id",
                label: "ID number",
                type: "TEXT",
                description: null,
              },
            ],
            modelReturns: { id: token! },
            vault,
          });
          expect(await h.service.extractForSession("session-1")).toBe(
            "captured",
          );
          expect(h.transcript()).not.toContain(value);
          expect(h.transcript()).toContain(token);
          expect(h.stored()!.create.data).toEqual({ id: value });
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a NAME field only ever stores a value that passes the person-name check", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom(
            "Rahul Mehta",
            "  राहुल   शर्मा ",
            "<b>Rahul</b>",
            "Rahul123",
            "javascript:alert(1)",
            "R",
            "9876543210",
          ),
          fc.string({ maxLength: 20 }),
        ),
        async (modelName) => {
          const h = makeHarness({
            messages: visitor,
            modelReturns: { name: modelName, note: "kept" },
          });
          await h.service.extractForSession("session-1");
          const data = h.stored()!.create.data;
          expect(data.note).toBe("kept");
          const cleaned = modelName.replace(/\[removed\]/gi, "").trim();
          const expected = cleaned === "" ? null : personName(cleaned);
          if (expected === null) expect(data).not.toHaveProperty("name");
          else expect(data.name).toBe(expected);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a later extraction never loses an earlier captured value: it only adds or replaces", async () => {
    const value = fc.oneof(plainPhrase, fc.integer(), fc.boolean());
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.constantFrom("email", "phone", "note"), value, {
          minKeys: 1,
        }),
        fc.dictionary(fc.constantFrom("email", "phone", "note"), value, {
          minKeys: 1,
        }),
        async (existing, fresh) => {
          const h = makeHarness({
            messages: visitor,
            modelReturns: fresh,
            existing,
          });
          expect(await h.service.extractForSession("session-1")).toBe(
            "captured",
          );
          const trimmed = Object.fromEntries(
            Object.entries(fresh).map(([k, v]) => [
              k,
              typeof v === "string" ? v.trim() : v,
            ]),
          );
          expect(h.stored()!.create.data).toEqual({ ...existing, ...trimmed });
        },
      ),
      RUNS,
    );
  });

  it("[invariant] outcome is 'retry' exactly when the model call failed, and a retry or empty result writes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(null),
          fc.constant({}),
          fc.dictionary(fc.constantFrom("email", "note"), plainPhrase, {
            minKeys: 1,
          }),
        ),
        async (modelReturns) => {
          const h = makeHarness({ messages: visitor, modelReturns });
          const outcome = await h.service.extractForSession("session-1");
          const expected =
            modelReturns === null
              ? "retry"
              : Object.keys(modelReturns).length === 0
                ? "empty"
                : "captured";
          expect(outcome).toBe(expected);
          expect(h.upsert).toHaveBeenCalledTimes(
            expected === "captured" ? 1 : 0,
          );
        },
      ),
      RUNS,
    );
  });
});
