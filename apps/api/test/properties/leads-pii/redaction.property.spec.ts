import fc from "fast-check";

import {
  DEFAULT_PAYLOAD_LIMITS,
  LLM_PAYLOAD_LIMITS,
  SENSITIVE_HEADERS,
  capJson,
  isSensitiveKey,
  maskSessionId,
  maskSessionInUrl,
  parseResponseBody,
  redact,
  safeMeta,
  sanitizeHeaders,
  type PayloadLimits,
} from "@/common/events/redaction.util";

import { RUNS, anyText } from "./arbitraries";

/**
 * Properties for what event_logs is allowed to store: no secrets, no bearer
 * session ids, no unbounded payloads (redaction.util.ts).
 */

const TOKEN_METRIC_KEYS = [
  "tokens",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "reasoningTokens",
  "promptTokens",
  "completionTokens",
  "maxTokens",
  "maxInputTokens",
  "maxOutputTokens",
  "timeToFirstToken",
  "timeToLastToken",
];

const SENSITIVE_FRAGMENTS = [
  "password",
  "passphrase",
  "secret",
  "apikey",
  "api_key",
  "api-key",
  "authorization",
  "credential",
  "cookie",
  "ssn",
  "card",
  "private_key",
  "privateKey",
  "client_secret",
  "clientSecret",
  "accessToken",
  "refreshToken",
  "token",
];

/** Applies a random upper/lower casing to each letter. */
const recased = (word: string) =>
  fc
    .array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((flips) =>
      word
        .split("")
        .map((ch, i) => (flips[i] ? ch.toUpperCase() : ch.toLowerCase()))
        .join(""),
    );

const idChar = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-".split(
    "",
  ),
);
/** A bearer id as nanoid / base64url writes it: 16-40 id characters. */
const bearerId = fc
  .array(idChar, { minLength: 16, maxLength: 40 })
  .map((cs) => cs.join(""));

const safeKey = fc.constantFrom(
  "content",
  "model",
  "inputTokens",
  "status",
  "items",
  "meta",
  "chatSessionId",
  "url",
);
const unsafeProtoKey = fc.constantFrom("__proto__", "constructor", "prototype");

const jsonLeaf = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
);
const payload = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: "small", maxDepth: 5 },
    jsonLeaf,
    fc.array(tie("node"), { maxLength: 5 }),
    fc.dictionary(
      fc.oneof(safeKey, fc.constantFrom(...SENSITIVE_FRAGMENTS, "sessionId")),
      tie("node"),
      { maxKeys: 5 },
    ),
  ),
})).node;

/** Visits every key/value pair of a redacted structure. */
const walk = (
  value: unknown,
  visit: (key: string, value: unknown) => void,
): void => {
  if (Array.isArray(value)) {
    value.forEach((v) => walk(v, visit));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      visit(k, v);
      walk(v, visit);
    }
  }
};

describe("isSensitiveKey (properties)", () => {
  it("[proved: exhaustive] [fix ceabb8c] every upper/lower casing of the 13 token-count and timing keys is NOT redacted", () => {
    let checked = 0;
    for (const key of TOKEN_METRIC_KEYS) {
      const lower = key.toLowerCase();
      const n = lower.length;
      for (let mask = 0; mask < 1 << n; mask++) {
        let variant = "";
        for (let i = 0; i < n; i++) {
          variant += mask & (1 << i) ? lower[i]!.toUpperCase() : lower[i]!;
        }
        if (isSensitiveKey(variant)) {
          throw new Error(`metric key ${variant} would be redacted`);
        }
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(300_000);
  });

  it("[fix ceabb8c] any other key containing 'token' or a secret word IS redacted, in any casing and with any prefix or suffix", () => {
    const affix = fc
      .array(fc.constantFrom(..."abcxyz_-.0123456789".split("")), {
        maxLength: 6,
      })
      .map((cs) => cs.join(""));
    fc.assert(
      fc.property(
        affix,
        fc.constantFrom(...SENSITIVE_FRAGMENTS).chain(recased),
        affix,
        (prefix, fragment, suffix) => {
          const key = `${prefix}${fragment}${suffix}`;
          fc.pre(
            !TOKEN_METRIC_KEYS.map((k) => k.toLowerCase()).includes(
              key.toLowerCase(),
            ),
          );
          expect(isSensitiveKey(key)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] the decision ignores letter case and never throws", () => {
    fc.assert(
      fc.property(fc.oneof(anyText, fc.string()), (key) => {
        expect(isSensitiveKey(key.toUpperCase())).toBe(
          isSensitiveKey(key.toLowerCase()),
        );
      }),
      RUNS,
    );
  });
});

describe("redact (properties)", () => {
  it("[invariant] under a sensitive key the value is always exactly [REDACTED], at every depth", () => {
    fc.assert(
      fc.property(payload, (value) => {
        walk(redact(value), (key, v) => {
          if (isSensitiveKey(key)) expect(v).toBe("[REDACTED]");
        });
      }),
      RUNS,
    );
  });

  it("[invariant] a secret stored under a sensitive key never appears anywhere in the output", () => {
    fc.assert(
      fc.property(
        payload,
        fc.constantFrom(...SENSITIVE_FRAGMENTS).chain(recased),
        fc.uuid(),
        (value, key, secret) => {
          const wrapped = { a: [{ [key]: secret }], [key]: { deep: secret } };
          const out = JSON.stringify(redact({ wrapped, value }));
          expect(out).not.toContain(secret);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the input is never mutated", () => {
    fc.assert(
      fc.property(payload, (value) => {
        const before = JSON.stringify(value);
        redact(value);
        expect(JSON.stringify(value)).toBe(before);
      }),
      RUNS,
    );
  });

  it("[invariant] redacting twice changes nothing", () => {
    fc.assert(
      fc.property(payload, (value) => {
        const once = redact(value);
        expect(redact(once)).toEqual(once);
      }),
      RUNS,
    );
  });

  it("[fix 593bb59] no string is longer than maxStringLength (+1 for the ellipsis) and no array longer than maxArrayLength, for any limits", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 80 }), { maxLength: 12 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 0, max: 10 }),
        (strings, maxStringLength, maxArrayLength) => {
          const limits: PayloadLimits = {
            ...DEFAULT_PAYLOAD_LIMITS,
            maxStringLength,
            maxArrayLength,
          };
          const out = redact(
            { list: strings, nested: [strings] },
            0,
            limits,
          ) as {
            list: string[];
            nested: string[][];
          };
          expect(out.list.length).toBeLessThanOrEqual(maxArrayLength);
          for (const s of [...out.list, ...(out.nested[0] ?? [])]) {
            expect(s.length).toBeLessThanOrEqual(maxStringLength + 1);
          }
          // A string within the limit is kept whole, not shortened.
          out.list.forEach((s, i) => {
            if (strings[i]!.length <= maxStringLength) {
              expect(s).toBe(strings[i]);
            } else {
              expect(s).toBe(`${strings[i]!.slice(0, maxStringLength)}…`);
            }
          });
        },
      ),
      RUNS,
    );
  });

  it("[fix 593bb59] an AI call's prompt of up to 100,000 characters is kept whole under LLM_PAYLOAD_LIMITS", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2001, max: 100_000 }), (length) => {
        const prompt = "p".repeat(length);
        expect(redact({ prompt }, 0, LLM_PAYLOAD_LIMITS)).toEqual({ prompt });
        // The default limits would have cut it (the bug the fix removed).
        expect((redact({ prompt }) as { prompt: string }).prompt).toHaveLength(
          2001,
        );
      }),
      { numRuns: 50 },
    );
  });

  it("[fix c84f3f4] [fix 2856792] a remote payload's __proto__, constructor and prototype keys are dropped, never applied", () => {
    fc.assert(
      fc.property(unsafeProtoKey, payload, (unsafeKey, nested) => {
        const remote = JSON.parse(
          `{"${unsafeKey}": {"polluted": "yes"}, "ok": ${JSON.stringify(nested ?? null)}, "deep": {"${unsafeKey}": {"polluted": "yes"}}}`,
        ) as Record<string, unknown>;
        const out = redact(remote) as Record<string, unknown>;
        expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
        expect(Object.getPrototypeOf(out.deep)).toBe(Object.prototype);
        expect(Object.keys(out).sort()).toEqual(["deep", "ok"]);
        expect(Object.keys(out.deep as object)).toEqual([]);
        expect(out.polluted).toBeUndefined();
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      }),
      RUNS,
    );
  });

  it("[invariant] binary data is reduced to its size, never its bytes", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }),
        fc.boolean(),
        (bytes, buf) => {
          const value = buf ? Buffer.from(bytes) : bytes;
          expect(redact({ audio: value })).toEqual({
            audio: { _binary: true, bytes: bytes.byteLength },
          });
        },
      ),
      RUNS,
    );
  });

  it("[invariant] nesting deeper than 7 levels is capped, so a cyclic object cannot hang or overflow", () => {
    fc.assert(
      fc.property(fc.integer({ min: 8, max: 40 }), (depth) => {
        let nested: Record<string, unknown> = { leaf: "x" };
        for (let i = 0; i < depth; i++) nested = { next: nested };
        expect(JSON.stringify(redact(nested))).toContain("[depth-capped]");

        const cyclic: Record<string, unknown> = { name: "loop" };
        cyclic.self = cyclic;
        expect(JSON.stringify(redact(cyclic))).toContain("[depth-capped]");
      }),
      { numRuns: 20 },
    );
  });

  it("[fix e99d729] a public session id under sessionId / publicSessionId (any casing) is cut to its first 8 characters", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("sessionId", "publicSessionId").chain(recased),
        bearerId,
        payload,
        (key, id, rest) => {
          const out = redact({ rest, inner: [{ [key]: id }], [key]: id });
          expect(JSON.stringify(out)).not.toContain(id);
          expect((out as Record<string, unknown>)[key]).toBe(
            `${id.slice(0, 8)}…`,
          );
        },
      ),
      RUNS,
    );
  });

  it("[fix e99d729] internal ids (chatSessionId, agentId) are not credentials and stay whole", () => {
    fc.assert(
      fc.property(fc.uuid(), (id) => {
        expect(redact({ chatSessionId: id, agentId: id })).toEqual({
          chatSessionId: id,
          agentId: id,
        });
      }),
      RUNS,
    );
  });
});

describe("maskSessionId / maskSessionInUrl (properties)", () => {
  const origin = fc.constantFrom("", "https://api.klivo.test", "/api/v1");

  it("[invariant] a masked id shows at most 8 characters of the original and masking twice changes nothing", () => {
    fc.assert(
      fc.property(fc.oneof(bearerId, anyText), (id) => {
        const masked = maskSessionId(id);
        if (id.length > 8) {
          expect(masked).toBe(`${id.slice(0, 8)}…`);
        } else if (id) {
          expect(masked).toBe(id);
        }
        expect(maskSessionId(masked)).toBe(masked);
      }),
      RUNS,
    );
    expect(maskSessionId(null)).toBe("null");
    expect(maskSessionId(undefined)).toBe("undefined");
  });

  it("[fix e99d729] a session id in the path of a session route never reaches the log whole", () => {
    fc.assert(
      fc.property(
        origin,
        fc.constantFrom(
          "public/chat",
          "conversations",
          "handover",
          "dev/ai/sessions",
        ),
        bearerId,
        fc.constantFrom("", "/messages", "/stream?x=1", "?page=2", "#top"),
        (base, route, id, tail) => {
          const url = `${base}/${route}/${id}${tail}`;
          const masked = maskSessionInUrl(url);
          expect(masked).not.toContain(id);
          expect(masked).toBe(`${base}/${route}/${id.slice(0, 8)}…${tail}`);
        },
      ),
      RUNS,
    );
  });

  it("[fix 062e871] an invitation token in an invitation route never reaches the log whole", () => {
    fc.assert(
      fc.property(
        origin,
        fc.constantFrom(
          "invitations/check",
          "invitations/validate",
          "invitations/open",
        ),
        bearerId,
        (base, route, token) => {
          const masked = maskSessionInUrl(`${base}/${route}/${token}`);
          expect(masked).not.toContain(token);
          expect(masked).toBe(`${base}/${route}/${token.slice(0, 8)}…`);
        },
      ),
      RUNS,
    );
  });

  it("[fix e99d729] a session id in a query parameter is cut, whatever the parameter's casing or position", () => {
    fc.assert(
      fc.property(
        fc
          .constantFrom("sessionId", "session", "publicSessionId")
          .chain(recased),
        bearerId,
        fc.boolean(),
        (param, id, first) => {
          const url = first
            ? `/widget/config?${param}=${id}&lang=hi#x`
            : `/widget/config?lang=hi&${param}=${id}`;
          const masked = maskSessionInUrl(url);
          expect(masked).not.toContain(id);
          expect(masked).toContain(`${param}=${id.slice(0, 8)}…`);
          expect(masked).toContain("lang=hi");
        },
      ),
      RUNS,
    );
  });

  it("[invariant] static route names and short segments stay readable; URLs with no bearer id are unchanged", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "/handover/inbox",
          "/conversations/export",
          "/public/chat/config",
          "/agents/123e4567-e89b-42d3-a456-426614174000",
          "/health",
          "/invitations",
        ),
        (url) => {
          expect(maskSessionInUrl(url)).toBe(url);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("[invariant] masking a URL is idempotent and never throws; empty values pass through", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText,
          fc
            .tuple(bearerId, bearerId)
            .map(
              ([a, b]) => `/conversations/${a}/x?sessionId=${b}&session=${a}`,
            ),
        ),
        (url) => {
          const once = maskSessionInUrl(url);
          expect(maskSessionInUrl(once)).toBe(once);
        },
      ),
      RUNS,
    );
    expect(maskSessionInUrl(null)).toBeNull();
    expect(maskSessionInUrl(undefined)).toBeUndefined();
    expect(maskSessionInUrl("")).toBe("");
  });
});

describe("sanitizeHeaders (properties)", () => {
  it("[proved: exhaustive] every upper/lower casing of every sensitive header name is dropped", () => {
    let checked = 0;
    for (const name of SENSITIVE_HEADERS) {
      const letters = [...name].flatMap((ch, i) =>
        /[a-z]/.test(ch) ? [i] : [],
      );
      for (let mask = 0; mask < 1 << letters.length; mask++) {
        const chars = [...name];
        letters.forEach((at, bit) => {
          if (mask & (1 << bit)) chars[at] = chars[at]!.toUpperCase();
        });
        const out = sanitizeHeaders({ [chars.join("")]: "secret-value" });
        if (out !== undefined) {
          throw new Error(`header ${chars.join("")} was kept`);
        }
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(500_000);
  });

  it("[invariant] a fetch Headers object is filtered the same way as a plain record", () => {
    for (const name of SENSITIVE_HEADERS) {
      expect(
        sanitizeHeaders(new Headers({ [name]: "secret-value", "x-ok": "1" })),
      ).toEqual({ "x-ok": "1" });
    }
  });

  it("[invariant] a secret sent in a sensitive header, in any casing, never appears in the result", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SENSITIVE_HEADERS).chain(recased),
        fc.uuid(),
        fc.dictionary(
          fc.constantFrom("user-agent", "x-request-id", "Content-Type", "host"),
          fc.string({ maxLength: 20 }),
        ),
        (header, secret, others) => {
          const out = sanitizeHeaders({ ...others, [header]: secret });
          expect(JSON.stringify(out ?? {})).not.toContain(secret);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] surviving header names are lower-case, values are strings, and an empty result is undefined", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.oneof(
            fc.constantFrom("User-Agent", "X-Request-Id", "Accept", "Cookie"),
            fc.string({ minLength: 1, maxLength: 8 }),
          ),
          fc.oneof(
            fc.string({ maxLength: 10 }),
            fc.array(fc.string({ maxLength: 5 }), { maxLength: 3 }),
            fc.constant(null),
            fc.constant(undefined),
            fc.integer(),
          ),
        ),
        (headers) => {
          const out = sanitizeHeaders(headers);
          if (out === undefined) return;
          expect(Object.keys(out).length).toBeGreaterThan(0);
          for (const [k, v] of Object.entries(out)) {
            expect(k).toBe(k.toLowerCase());
            expect(typeof v).toBe("string");
          }
        },
      ),
      RUNS,
    );
    expect(sanitizeHeaders(null)).toBeUndefined();
    expect(sanitizeHeaders({})).toBeUndefined();
  });
});

describe("capJson / safeMeta / parseResponseBody (properties)", () => {
  it("[invariant] the result is either the redacted value within the cap, or a truncation marker with a bounded preview", () => {
    fc.assert(
      fc.property(
        payload,
        fc.integer({ min: 2, max: 400 }),
        fc.integer({ min: 0, max: 100 }),
        (value, maxBytes, truncatedPreviewChars) => {
          const limits: PayloadLimits = {
            ...DEFAULT_PAYLOAD_LIMITS,
            maxBytes,
            truncatedPreviewChars,
          };
          const out = capJson(value, limits);
          if (value === null || value === undefined) {
            expect(out).toBeUndefined();
            return;
          }
          const full = JSON.stringify(redact(value, 0, limits));
          if (full.length <= maxBytes) {
            expect(out).toEqual(redact(value, 0, limits));
          } else {
            expect(out).toEqual({
              _truncated: true,
              _bytes: full.length,
              preview: full.slice(0, truncatedPreviewChars),
            });
          }
        },
      ),
      RUNS,
    );
  });

  it("[invariant] capJson never throws: null and undefined give undefined, unserializable values give a marker", () => {
    expect(capJson(null)).toBeUndefined();
    expect(capJson(undefined)).toBeUndefined();
    fc.assert(
      fc.property(fc.bigInt(), (big) => {
        expect(capJson({ big })).toEqual({ _unserializable: true });
      }),
      { numRuns: 20 },
    );
  });

  it("[invariant] safeMeta is one line of at most 501 characters, never contains a redacted secret, and never throws", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ maxLength: 10 }), payload, { maxKeys: 6 }),
        fc.uuid(),
        (meta, secret) => {
          const line = safeMeta({ ...meta, apiKey: secret });
          expect(line.length).toBeLessThanOrEqual(501);
          expect(line).not.toContain(secret);
          expect(line).not.toContain("\n");
        },
      ),
      RUNS,
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(typeof safeMeta(cyclic)).toBe("string");
    expect(safeMeta({ big: BigInt(1) })).toBe("[meta-unserializable]");
  });

  it("[invariant] parseResponseBody returns parsed JSON for JSON, the text itself otherwise, and undefined for nothing", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), anyText), (value) => {
        if (typeof value === "string") {
          let expected: unknown = value || undefined;
          try {
            if (value) expected = JSON.parse(value) as unknown;
          } catch {
            // not JSON: the text is kept as it is
          }
          expect(parseResponseBody(value)).toEqual(expected);
        } else {
          const body = JSON.stringify(value);
          expect(parseResponseBody(body)).toEqual(JSON.parse(body));
        }
      }),
      RUNS,
    );
    expect(parseResponseBody(undefined)).toBeUndefined();
  });

  // COUNTEREXAMPLES — the cap is named and documented in bytes ("enforce the
  // byte cap", "bounded storage") but is measured in UTF-16 code units, and
  // the truncation marker is not itself held to the cap.

  it.failing(
    "[counterexample] a Hindi payload within the 'byte' cap is stored at three times maxBytes",
    () => {
      // 30,000 Devanagari characters: json.length is 30,011 (under 32,768) but
      // the stored UTF-8 row is about 90 KB.
      // Expected: stored bytes <= maxBytes. Actual: 90,011 bytes.
      const stored = capJson(
        { text: "क".repeat(30_000) },
        {
          ...DEFAULT_PAYLOAD_LIMITS,
          maxStringLength: 100_000,
          maxBytes: 32_768,
        },
      );
      expect(
        Buffer.byteLength(JSON.stringify(stored), "utf8"),
      ).toBeLessThanOrEqual(32_768);
    },
  );

  it.failing(
    "[counterexample] an oversized AI call's truncation marker is itself larger than maxBytes",
    () => {
      // LLM_PAYLOAD_LIMITS keeps a 262,144-character preview of the JSON text;
      // stored as a JSON string, every quote in it is escaped again.
      // Expected: the stored row is within maxBytes. Actual: about 1.5x.
      const messages = Array.from({ length: 400 }, () => ({
        role: "user",
        content: '"'.repeat(1000),
      }));
      const stored = capJson({ messages }, LLM_PAYLOAD_LIMITS);
      expect((stored as { _truncated?: boolean })._truncated).toBe(true);
      expect(JSON.stringify(stored).length).toBeLessThanOrEqual(
        LLM_PAYLOAD_LIMITS.maxBytes,
      );
    },
  );
});
