import fc from "fast-check";

import type { CryptoService } from "@/common/crypto/crypto.service";
import { PiiDetectionService } from "@/modules/pii/pii-detection.service";
import { detectPii } from "@/modules/pii/pii-patterns";
import {
  PiiTokenizerService,
  TOKEN_PATTERN,
  type PiiSessionContext,
} from "@/modules/pii/pii-tokenizer.service";
import { StreamDetokenizer } from "@/modules/pii/stream-detokenizer";
import type { PrismaService } from "@/services/prisma.service";

import {
  RUNS,
  anyText,
  bankAccount,
  dateWithYear,
  email,
  ifsc,
  pan,
  plainPhrase,
} from "./arbitraries";

/**
 * The reversible half of PII redaction: the session vault
 * (PiiSessionContext) and the streaming detokenizer. Prisma and crypto are
 * stubbed in memory; detection is the real recognizer set.
 */

interface VaultRow {
  organizationId: string;
  chatSessionId: string;
  category: string;
  token: string;
  valueHash: string;
  valueEncrypted: string;
  last4: string;
}

function makeVault(options: { failWrites?: boolean } = {}) {
  const rows: VaultRow[] = [];
  const findMany = jest.fn(
    (args: { where: { chatSessionId: string; organizationId: string } }) =>
      Promise.resolve(
        rows.filter(
          (r) =>
            r.chatSessionId === args.where.chatSessionId &&
            r.organizationId === args.where.organizationId,
        ),
      ),
  );
  const createMany = jest.fn((args: { data: VaultRow[] }) => {
    if (options.failWrites) return Promise.reject(new Error("db down"));
    rows.push(...args.data);
    return Promise.resolve({ count: args.data.length });
  });
  const prisma = { piiToken: { findMany, createMany } };
  const crypto = {
    hmacKey: () => Buffer.from("property-test-hmac-key"),
    encrypt: (plain: string) => `enc:${plain}`,
    decrypt: (stored: string) => stored.slice(4),
  };
  const service = new PiiTokenizerService(
    prisma as unknown as PrismaService,
    crypto as unknown as CryptoService,
    new PiiDetectionService(),
  );
  return { service, rows, findMany, createMany };
}

/** A VAULT-tier value together with the context word its recognizer needs. */
const vaultValue = fc.oneof(
  pan.map((value) => ({ value, phrase: `PAN ${value}` })),
  ifsc.map((value) => ({ value, phrase: `IFSC ${value}` })),
  bankAccount.map((value) => ({ value, phrase: `account ${value}` })),
  dateWithYear
    .filter((d) => !/^\d{4}[./]/.test(d))
    .map((value) => ({ value, phrase: `born ${value}` })),
);

/** A visitor message: words, emails and VAULT-tier values. No "[" anywhere. */
const visitorMessage = fc
  .array(
    fc.oneof(
      plainPhrase.map((phrase) => ({ value: null, phrase })),
      email.map((phrase) => ({ value: null, phrase })),
      vaultValue,
    ),
    { minLength: 1, maxLength: 6 },
  )
  .map((parts) => ({
    text: parts.map((p) => p.phrase).join(", "),
    values: parts.flatMap((p) => (p.value === null ? [] : [p.value])),
  }));

const sessionId = fc.uuid();

describe("PiiSessionContext (properties)", () => {
  it("[invariant] tokenize then detokenize gives back the original text", async () => {
    await fc.assert(
      fc.asyncProperty(visitorMessage, sessionId, async ({ text }, session) => {
        const ctx = await makeVault().service.forSession("org-1", session);
        expect(ctx.detokenize(ctx.tokenize(text))).toBe(text);
      }),
      RUNS,
    );
  });

  it("[invariant] after tokenizing, no VAULT-tier value is left for the model to read", async () => {
    await fc.assert(
      fc.asyncProperty(
        visitorMessage,
        sessionId,
        async ({ text, values }, session) => {
          const ctx = await makeVault().service.forSession("org-1", session);
          const tokenized = ctx.tokenize(text);
          for (const value of values) {
            // A value can only remain if a stricter recognizer did not claim
            // it as VAULT-tier in the first place.
            const claimed = detectPii(text).some(
              (m) => m.tier === "TOKENIZE" && m.value === value,
            );
            if (claimed) expect(tokenized).not.toContain(value);
          }
          expect(
            detectPii(tokenized).filter((m) => m.tier === "TOKENIZE"),
          ).toEqual([]);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the same value always gets the same placeholder, and different values never share one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(vaultValue, { minLength: 1, maxLength: 6 }),
        sessionId,
        async (values, session) => {
          const ctx = await makeVault().service.forSession("org-1", session);
          const tokenOf = new Map<string, string>();
          for (const { value, phrase } of [...values, ...values]) {
            const out = ctx.tokenize(phrase);
            const token = TOKEN_PATTERN.exec(out)?.[0];
            TOKEN_PATTERN.lastIndex = 0;
            if (!token) continue; // a stricter recognizer claimed the value
            const key = value.trim().toLowerCase();
            expect(tokenOf.get(key) ?? token).toBe(token);
            tokenOf.set(key, token);
            expect(ctx.detokenize(token)).toBe(value);
          }
          const tokens = [...tokenOf.values()];
          expect(new Set(tokens).size).toBe(tokens.length);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] placeholders survive a flush: a later turn of the same session reuses and re-hydrates them", async () => {
    await fc.assert(
      fc.asyncProperty(visitorMessage, sessionId, async ({ text }, session) => {
        const vault = makeVault();
        const first = await vault.service.forSession("org-1", session);
        const tokenized = first.tokenize(text);
        await first.flush();
        expect(first.hasPending).toBe(false);

        const second = await vault.service.forSession("org-1", session);
        expect(second.tokenize(text)).toBe(tokenized);
        expect(second.hasPending).toBe(false);
        expect(second.detokenize(tokenized)).toBe(text);
      }),
      RUNS,
    );
  });

  it("[invariant] the vault stores every value encrypted, with only its last 4 characters in the clear", async () => {
    await fc.assert(
      fc.asyncProperty(visitorMessage, sessionId, async ({ text }, session) => {
        const vault = makeVault();
        const ctx = await vault.service.forSession("org-1", session);
        ctx.tokenize(text);
        await ctx.flushOrThrow();
        for (const row of vault.rows) {
          const value = row.valueEncrypted.slice(4);
          expect(row.valueEncrypted.startsWith("enc:")).toBe(true);
          expect(row.last4.length).toBeLessThanOrEqual(4);
          expect(value.replace(/[^A-Za-z0-9]/g, "").endsWith(row.last4)).toBe(
            true,
          );
          expect(row.token).toMatch(/^\[[A-Z_]+_\d+\]$/);
          expect(row.valueHash).toMatch(/^[0-9a-f]{64}$/);
          expect(row.valueHash).not.toContain(value);
        }
      }),
      RUNS,
    );
  });

  it("[fix 18b67e8] the vault is read by session AND organization, so another tenant's session id reads nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultValue,
        sessionId,
        fc.uuid(),
        fc.uuid(),
        async ({ phrase, value }, session, orgA, orgB) => {
          fc.pre(orgA !== orgB);
          const vault = makeVault();
          const owner = await vault.service.forSession(orgA, session);
          const tokenized = owner.tokenize(phrase);
          await owner.flush();
          fc.pre(tokenized !== phrase);

          const other = await vault.service.forSession(orgB, session);
          expect(vault.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: { chatSessionId: session, organizationId: orgB },
            }),
          );
          expect(other.hasTokens).toBe(false);
          expect(other.detokenize(tokenized)).toBe(tokenized);
          expect(other.detokenize(tokenized)).not.toContain(value);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the lookup hash is scoped to the session: the same value in two sessions never shares a hash", () => {
    const { service } = makeVault();
    fc.assert(
      fc.property(vaultValue, sessionId, sessionId, ({ value }, a, b) => {
        fc.pre(a !== b);
        expect(service.hashValue(a, value)).not.toBe(
          service.hashValue(b, value),
        );
        expect(service.hashValue(a, value)).toBe(
          service.hashValue(a, `  ${value.toUpperCase()} `),
        );
      }),
      RUNS,
    );
  });

  it("[invariant] detokenize leaves unknown placeholders and arbitrary text alone", async () => {
    await fc.assert(
      fc.asyncProperty(anyText, sessionId, async (text, session) => {
        const ctx = await makeVault().service.forSession("org-1", session);
        expect(ctx.detokenize(text)).toBe(text);
        ctx.tokenize("PAN ABCDE1234F");
        expect(ctx.detokenize(text.replace(/\[PAN_1\]/g, ""))).toBe(
          text.replace(/\[PAN_1\]/g, ""),
        );
      }),
      RUNS,
    );
  });

  it("[invariant] redactForStorage never returns a VAULT-tier or HARD_DROP value, even when the vault write fails", async () => {
    await fc.assert(
      fc.asyncProperty(
        visitorMessage,
        sessionId,
        fc.boolean(),
        async ({ text, values }, session, failWrites) => {
          const vault = makeVault({ failWrites });
          const stored = await vault.service.redactForStorage(
            "org-1",
            session,
            text,
          );
          for (const value of values) {
            const claimed = detectPii(text).some(
              (m) => m.tier !== "ALLOW" && m.value === value,
            );
            if (claimed) expect(stored).not.toContain(value);
          }
          if (failWrites) {
            // No token may be stored whose value could not be saved.
            expect(stored).not.toMatch(TOKEN_PATTERN);
            TOKEN_PATTERN.lastIndex = 0;
            expect(vault.rows).toHaveLength(0);
          } else {
            for (const token of stored.match(TOKEN_PATTERN) ?? []) {
              expect(vault.rows.map((r) => r.token)).toContain(token);
            }
          }
        },
      ),
      RUNS,
    );
  });
});

describe("StreamDetokenizer (properties)", () => {
  /** Splits `text` at the given cut points (taken modulo its length). */
  const chunk = (text: string, cuts: number[]): string[] => {
    const points = [
      ...new Set(cuts.map((c) => (text.length ? c % text.length : 0))),
    ].sort((a, b) => a - b);
    const chunks: string[] = [];
    let from = 0;
    for (const p of points) {
      chunks.push(text.slice(from, p));
      from = p;
    }
    chunks.push(text.slice(from));
    return chunks;
  };

  const streamed = (ctx: PiiSessionContext | null, chunks: string[]) => {
    const stream = new StreamDetokenizer(ctx);
    return chunks.map((c) => stream.push(c)).join("") + stream.end();
  };

  /** Model output: words, real placeholders, and bracket noise that is not ours. */
  const modelReply = (tokens: string[]) =>
    fc
      .array(
        fc.oneof(
          plainPhrase,
          fc.constantFrom(
            ...tokens,
            "[PAN_99]",
            "[",
            "]",
            "[x]",
            "[A",
            "[[",
            "[DOB_",
            "[link](url)",
          ),
          fc.string({ maxLength: 8 }),
          fc.constant("[" + "A".repeat(45)),
        ),
        { maxLength: 10 },
      )
      .map((parts) => parts.join(""));

  it("[invariant] however the reply is chunked, the stream gives exactly what detokenizing the whole reply gives", async () => {
    const ctx = await makeVault().service.forSession("org-1", "session-1");
    ctx.tokenize("PAN ABCDE1234F, account 123456789012, born 01/02/1990");
    const tokens = ["[PAN_1]", "[BANK_ACCOUNT_1]", "[DOB_1]"];
    expect(tokens.map((t) => ctx.detokenize(t))).toEqual([
      "ABCDE1234F",
      "123456789012",
      "01/02/1990",
    ]);

    fc.assert(
      fc.property(
        modelReply(tokens),
        fc.array(fc.nat(), { maxLength: 12 }),
        (reply, cuts) => {
          expect(streamed(ctx, chunk(reply, cuts))).toBe(ctx.detokenize(reply));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] character-by-character streaming never shows a partial or raw placeholder", async () => {
    const ctx = await makeVault().service.forSession("org-1", "session-1");
    ctx.tokenize("PAN ABCDE1234F, account 123456789012");
    const tokens = ["[PAN_1]", "[BANK_ACCOUNT_1]"];
    fc.assert(
      fc.property(
        fc
          .array(fc.oneof(plainPhrase, fc.constantFrom(...tokens)), {
            maxLength: 8,
          })
          .map((p) => p.join(" ")),
        (reply) => {
          const stream = new StreamDetokenizer(ctx);
          let shown = "";
          for (const ch of reply) {
            shown += stream.push(ch);
            expect(shown).not.toContain("[");
          }
          shown += stream.end();
          expect(shown).toBe(ctx.detokenize(reply));
        },
      ),
      RUNS,
    );
  });

  it("[invariant] with no vault (or an empty one) every chunk passes straight through, with nothing held back", async () => {
    const empty = await makeVault().service.forSession("org-1", "session-1");
    fc.assert(
      fc.property(
        fc.array(fc.oneof(anyText, fc.constant("[PAN_1")), { maxLength: 8 }),
        fc.boolean(),
        (chunks, useNull) => {
          const stream = new StreamDetokenizer(useNull ? null : empty);
          for (const c of chunks) expect(stream.push(c)).toBe(c);
          expect(stream.end()).toBe("");
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the held-back tail is bounded: never more than 40 characters wait for a closing bracket", async () => {
    const ctx = await makeVault().service.forSession("org-1", "session-1");
    ctx.tokenize("PAN ABCDE1234F");
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constantFrom("[", "A", "_", "1", "]", "x", " "),
            fc.string({ maxLength: 5 }),
          ),
          { maxLength: 120 },
        ),
        (chunks) => {
          const stream = new StreamDetokenizer(ctx);
          let pushed = 0;
          let emitted = 0;
          for (const c of chunks) {
            pushed += c.length;
            emitted += stream.push(c).replace(/ABCDE1234F/g, "[PAN_1]").length;
            expect(pushed - emitted).toBeLessThanOrEqual(40);
            expect(pushed - emitted).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      RUNS,
    );
  });
});
