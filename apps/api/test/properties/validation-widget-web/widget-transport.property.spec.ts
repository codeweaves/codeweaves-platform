/**
 * Properties of the widget's transport helpers: the SSE parser, the allowed
 * domain check, the error mapping and the URL gates
 * (apps/widget/src/utils/{sse-parser,domain-validator,url}.ts,
 * apps/widget/src/services/api-errors.ts).
 */
import fc from "fast-check";
import {
  parseSSEStream,
  type SSEEvent,
} from "../../../../widget/src/utils/sse-parser";
import { isDomainAllowed } from "../../../../widget/src/utils/domain-validator";
import { isSafeUrl } from "../../../../widget/src/utils/url";
import {
  mapResponseError,
  networkError,
  timeoutError,
} from "../../../../widget/src/services/api-errors";

const RUNS = { numRuns: 200 };

// ---------------------------------------------------------------- SSE parser

/** A reader that hands out `bytes` cut at the given offsets. */
function readerOf(
  bytes: Uint8Array,
  cuts: number[],
): ReadableStreamDefaultReader<Uint8Array> {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort(
    (a, b) => a - b,
  );
  const chunks: Uint8Array[] = [];
  let from = 0;
  for (const p of [...points, bytes.length]) {
    chunks.push(bytes.slice(from, p));
    from = p;
  }
  let i = 0;
  return {
    read: () =>
      Promise.resolve(
        i < chunks.length
          ? { done: false as const, value: chunks[i++]! }
          : { done: true as const, value: undefined },
      ),
    releaseLock: () => undefined,
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;
}

async function parse(stream: string, cuts: number[] = []): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  const reader = readerOf(new TextEncoder().encode(stream), cuts);
  for await (const event of parseSSEStream(reader)) out.push(event);
  return out;
}

const content = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc.constantFrom(
    "नमस्ते",
    "😀 emoji",
    "line\nbreak",
    "data: not a field",
    "a\r\nb",
    "\n\n",
    "{}",
  ),
);
const sent: fc.Arbitrary<SSEEvent> = fc.oneof(
  fc.record({ type: fc.constant("session" as const), sessionId: fc.uuid() }),
  fc.record({ type: fc.constant("chunk" as const), content }),
  fc.record({
    type: fc.constant("done" as const),
    sessionId: fc.uuid(),
    messageId: fc.uuid(),
    metadata: fc.dictionary(fc.string({ maxLength: 5 }), fc.integer()),
    handoverState: fc.constantFrom("AI", "REQUESTED", "ACTIVE_HUMAN"),
  }),
  fc.record({
    type: fc.constant("paused" as const),
    handoverState: fc.constantFrom("REQUESTED", "ACTIVE_HUMAN"),
    message: content,
  }),
  fc.record({
    type: fc.constant("error" as const),
    message: content,
    code: fc.constantFrom("RATE_LIMITED", "AGENT_UNAVAILABLE", "INTERNAL"),
    retryAfterSeconds: fc.integer({ min: 0, max: 3600 }),
  }),
);
/** Lines a server or proxy may add that carry no event. */
const noise = fc.constantFrom(
  "",
  ": keep-alive\n",
  "event: message\n",
  "id: 42\n",
  "retry: 3000\n",
);
const frame = (eol: string) =>
  fc.tuple(noise, sent, fc.boolean()).map(([n, event, space]) => ({
    event,
    wire: `${n}data:${space ? " " : ""}${JSON.stringify(event)}\n\n`.replace(
      /\n/g,
      eol,
    ),
  }));
const cutsArb = fc.array(fc.nat(), { maxLength: 12 });

describe("parseSSEStream", () => {
  it("[invariant] every event the server writes is delivered once, in order, unchanged (LF, CRLF or CR line endings)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .constantFrom("\n", "\r\n", "\r")
          .chain((eol) => fc.array(frame(eol), { maxLength: 8 })),
        async (frames) => {
          const events = await parse(frames.map((f) => f.wire).join(""));
          expect(events).toEqual(frames.map((f) => f.event));
        },
      ),
      RUNS,
    );
  });

  it("[invariant] chunking independence: however the bytes are split, inside a multi-byte character included, the events are the same (LF streams)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(frame("\n"), { maxLength: 8 }),
        cutsArb,
        async (frames, cuts) => {
          const stream = frames.map((f) => f.wire).join("");
          expect(await parse(stream, cuts)).toEqual(frames.map((f) => f.event));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[proved: exhaustive] one stream with multi-byte text, cut at every single byte offset and at every pair of offsets, always yields the same events", async () => {
    const events: SSEEvent[] = [
      { type: "session", sessionId: "s-1" },
      { type: "chunk", content: "नमस्ते 😀" },
      { type: "done", sessionId: "s-1", messageId: "m-1", metadata: {} },
    ];
    const stream = events
      .map((e) => `: ping\ndata: ${JSON.stringify(e)}\n\n`)
      .join("");
    const expected = await parse(stream);
    expect(expected).toEqual([
      events[0],
      events[1],
      { ...events[2], handoverState: undefined },
    ]);
    const length = new TextEncoder().encode(stream).length;
    for (let a = 0; a <= length; a++) {
      expect(await parse(stream, [a])).toEqual(expected);
      for (let b = a + 1; b <= length; b++) {
        expect(await parse(stream, [a, b])).toEqual(expected);
      }
    }
  });

  it("[invariant] a final event without its closing blank line is still delivered", async () => {
    await fc.assert(
      fc.asyncProperty(sent, cutsArb, async (event, cuts) => {
        const events = await parse(`data: ${JSON.stringify(event)}`, cuts);
        expect(events).toEqual([event]);
      }),
      RUNS,
    );
  });

  it("[invariant] a malformed or unknown message is dropped without stopping the events around it", async () => {
    const junk = fc.constantFrom(
      "data: {not json\n\n",
      'data: {"type":"mystery"}\n\n',
      "data: \n\n",
      "data: null\n\n",
      'data: "chunk"\n\n',
      "event: chunk\n\n",
      "\n\n\n\n",
      ": only a comment\n\n",
    );
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              junk.map((wire) => ({ event: null as SSEEvent | null, wire })),
              frame("\n"),
            ),
            { maxLength: 8 },
          ),
          cutsArb,
          async (frames, cuts) => {
            const events = await parse(
              frames.map((f) => f.wire).join(""),
              cuts,
            );
            expect(events).toEqual(
              frames.flatMap((f) => (f.event ? [f.event] : [])),
            );
          },
        ),
        RUNS,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("[fix f7c0d94] an error event carries the wait time exactly when the server sent a number; anything else is left out", async () => {
    const wait = fc.oneof(
      fc.integer({ min: 0, max: 86400 }).map((n) => n as unknown),
      fc.constantFrom<unknown>("30", null, true, { s: 1 }, [5], undefined),
    );
    await fc.assert(
      fc.asyncProperty(wait, cutsArb, async (retryAfterSeconds, cuts) => {
        const wire = `data: ${JSON.stringify({ type: "error", message: "Slow down", code: "RATE_LIMITED", retryAfterSeconds })}\n\n`;
        const [event] = await parse(wire, cuts);
        expect(event).toEqual(
          typeof retryAfterSeconds === "number"
            ? {
                type: "error",
                message: "Slow down",
                code: "RATE_LIMITED",
                retryAfterSeconds,
              }
            : { type: "error", message: "Slow down", code: "RATE_LIMITED" },
        );
      }),
      RUNS,
    );
  });

  it("[invariant] the reader lock is always released, also when the consumer stops early", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(frame("\n"), { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        async (frames, stopEarly) => {
          let released = 0;
          const reader = readerOf(
            new TextEncoder().encode(frames.map((f) => f.wire).join("")),
            [],
          );
          reader.releaseLock = () => {
            released++;
          };
          for await (const event of parseSSEStream(reader)) {
            void event;
            if (stopEarly) break;
          }
          expect(released).toBe(1);
        },
      ),
      { numRuns: 60 },
    );
  });

  // The parser states that it accepts all three SSE line endings and
  // normalises "\r\n" to "\n" per network chunk (sse-parser.ts:77-80). When a
  // chunk boundary falls between the "\r" and the "\n" of one CRLF, the lone
  // "\r" becomes "\n" and the next chunk's "\n" is kept, so one line break is
  // read as the blank line that ends an event. A message whose data spans two
  // lines is then split into two unparseable halves and silently lost.
  // Expected: the same single chunk event as when the bytes arrive whole.
  it.failing(
    "[counterexample] chunking independence holds for CRLF streams: a chunk boundary inside a CRLF does not split an event",
    async () => {
      const warn = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      try {
        const stream =
          'data: {"type":"chunk",\r\ndata: "content":"hi"}\r\n\r\n';
        const whole = await parse(stream);
        expect(whole).toEqual([{ type: "chunk", content: "hi" }]);
        const cutInsideCrlf = stream.indexOf("\r\n") + 1;
        expect(await parse(stream, [cutInsideCrlf])).toEqual(whole);
      } finally {
        warn.mockRestore();
      }
    },
  );
});

// ------------------------------------------------------------ allowed domains

const labelArb = fc
  .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")), {
    minLength: 1,
    maxLength: 8,
  })
  .map((c) => c.join(""));
const domainArb = fc
  .tuple(labelArb, fc.constantFrom("com", "in", "co.uk", "example.org"))
  .map(([l, tld]) => `${l}.${tld}`);
const DEV = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"];
const mixCase = (s: string, flips: boolean[]): string =>
  [...s]
    .map((c, i) => (flips[i % flips.length] ? c.toUpperCase() : c))
    .join("");

describe("isDomainAllowed", () => {
  it("[fix 3d6d481] with no allowed domains, every host except the four development hosts is blocked", () => {
    fc.assert(
      fc.property(
        fc.oneof(domainArb, fc.string({ maxLength: 30 }), fc.domain()),
        fc.array(fc.constantFrom("", "   ", "\t"), { maxLength: 3 }),
        (host, blanks) => {
          fc.pre(!DEV.includes(host.toLowerCase().trim()));
          expect(isDomainAllowed(host, [])).toBe(false);
          // Blank entries are not domains: they allow nothing either.
          expect(isDomainAllowed(host, blanks)).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[proved: exhaustive] the development hosts are allowed with any list, in any letter case, and no other host gets that pass", () => {
    for (const host of DEV) {
      expect(isDomainAllowed(host, [])).toBe(true);
      expect(isDomainAllowed(host.toUpperCase(), ["example.com"])).toBe(true);
      expect(isDomainAllowed(` ${host} `, [])).toBe(true);
    }
    for (const host of [
      "localhost.evil.com",
      "evil-localhost",
      "127.0.0.1.evil.com",
      "127.0.0.2",
      "::1",
      "0.0.0.0.com",
      "",
    ]) {
      expect(isDomainAllowed(host, [])).toBe(false);
    }
  });

  it("[invariant] an exact entry allows that host only: not a subdomain, not a longer name that merely ends or starts with it", () => {
    fc.assert(
      fc.property(domainArb, labelArb, (domain, other) => {
        expect(isDomainAllowed(domain, [domain])).toBe(true);
        expect(isDomainAllowed(`${other}.${domain}`, [domain])).toBe(false);
        expect(isDomainAllowed(`${other}${domain}`, [domain])).toBe(false);
        expect(isDomainAllowed(`${domain}.${other}`, [domain])).toBe(false);
        expect(isDomainAllowed(`${domain}${other}`, [domain])).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("[invariant] a wildcard entry allows the base and any depth of subdomain, and never a look-alike without the dot", () => {
    fc.assert(
      fc.property(
        domainArb,
        fc.array(labelArb, { minLength: 1, maxLength: 3 }),
        labelArb,
        (base, subs, other) => {
          // "a.a" + ".a" is "a.a.a", a real subdomain of the base: skip
          // generated look-alikes that are in fact subdomains.
          fc.pre(
            ![
              `${other}${base}`,
              `${base}.${other}`,
              `${base}.${other}.com`,
            ].some((host) => host.endsWith(`.${base}`)),
          );
          const entry = [`*.${base}`];
          expect(isDomainAllowed(base, entry)).toBe(true);
          expect(isDomainAllowed(`${subs.join(".")}.${base}`, entry)).toBe(
            true,
          );
          expect(isDomainAllowed(`${other}${base}`, entry)).toBe(false);
          expect(isDomainAllowed(`${base}.${other}`, entry)).toBe(false);
          expect(isDomainAllowed(`${base}.${other}.com`, entry)).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] the answer does not depend on letter case, surrounding spaces, entry order or extra unrelated entries being removed", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          domainArb,
          fc.tuple(labelArb, domainArb).map(([s, d]) => `${s}.${d}`),
        ),
        fc.array(
          fc.oneof(
            domainArb,
            domainArb.map((d) => `*.${d}`),
          ),
          { maxLength: 5 },
        ),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        (host, list, flips) => {
          const answer = isDomainAllowed(host, list);
          expect(isDomainAllowed(mixCase(host, flips), list)).toBe(answer);
          expect(
            isDomainAllowed(
              ` ${host} `,
              list.map((p) => ` ${mixCase(p, flips)} `),
            ),
          ).toBe(answer);
          expect(isDomainAllowed(host, [...list].reverse())).toBe(answer);
          // Allowed means some single entry allows it (no entry ever blocks).
          expect(list.some((p) => isDomainAllowed(host, [p]))).toBe(answer);
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------- error map

const jsonResponse = (status: number, body: unknown): Response =>
  ({
    status,
    json: () =>
      body === undefined
        ? Promise.reject(new Error("not json"))
        : Promise.resolve(body),
  }) as unknown as Response;

describe("mapResponseError", () => {
  it("[invariant] every failed status maps to an error with a non-empty visitor message, and is retryable exactly for 410, 429 and 5xx", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 599 }),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.jsonValue(),
          fc.record({ message: fc.string(), errors: fc.array(fc.jsonValue()) }),
        ),
        async (status, body) => {
          const error = await mapResponseError(jsonResponse(status, body));
          expect(error.status).toBe(status);
          expect(typeof error.userMessage).toBe("string");
          expect(error.userMessage.length).toBeGreaterThan(0);
          expect(error.retryable).toBe(
            status === 410 || status === 429 || status >= 500,
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[proved: exhaustive] every status from 400 to 599 with an unreadable body gets a fixed message and the right retry flag", async () => {
    for (let status = 400; status <= 599; status++) {
      const error = await mapResponseError(jsonResponse(status, undefined));
      expect(error.userMessage.length).toBeGreaterThan(0);
      expect(error.retryable).toBe(
        status === 410 || status === 429 || status >= 500,
      );
      expect(error.retryAfterSeconds).toBeUndefined();
    }
  });

  it("[fix 825fad2] a rejected message (400) shows the API's own field message whenever there is one, and a generic line otherwise", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string(),
          fc.constantFrom<unknown>(null, 5, { nested: "x" }, undefined),
        ),
        fc.array(fc.record({ field: fc.string(), message: fc.string() }), {
          maxLength: 2,
        }),
        async (first, more) => {
          const body = {
            message: "Validation failed",
            errors: [{ field: "chatInput", message: first }, ...more],
          };
          const error = await mapResponseError(jsonResponse(400, body));
          expect(error.retryable).toBe(false);
          expect(error.userMessage).toBe(
            typeof first === "string" && first
              ? first
              : "Something went wrong. Please try again.",
          );
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a 429 carries the wait time exactly when the body has a numeric retryAfterSeconds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: 0, max: 86400 }).map((n) => n as unknown),
          fc.constantFrom<unknown>("30", null, undefined, {}, true),
        ),
        async (retryAfterSeconds) => {
          const error = await mapResponseError(
            jsonResponse(429, { message: "Slow down", retryAfterSeconds }),
          );
          expect(error.retryable).toBe(true);
          expect(error.userMessage).toBe("Slow down");
          expect(error.retryAfterSeconds).toBe(
            typeof retryAfterSeconds === "number"
              ? retryAfterSeconds
              : undefined,
          );
        },
      ),
      RUNS,
    );
  });

  it("[proved: exhaustive] a network failure is retryable, a timeout is not, and both have status 0", () => {
    expect(networkError(new Error("x"))).toMatchObject({
      status: 0,
      retryable: true,
    });
    expect(timeoutError()).toMatchObject({ status: 0, retryable: false });
  });
});

// ---------------------------------------------------------------- URL gate

describe("isSafeUrl", () => {
  it("[invariant] only an address that starts with https:// is safe; no other scheme, and no leading character, gets through", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.webUrl({ validSchemes: ["http", "https", "ftp", "ws"] }),
          fc.string({ maxLength: 30 }),
          fc.constantFrom(
            "javascript:alert(1)",
            "javascript:https://x",
            " https://x.com",
            "\thttps://x.com",
            "HTTPS://X.COM",
            "data:text/html,https://",
            "//x.com",
            "http://x.com",
          ),
        ),
        (url) => {
          expect(isSafeUrl(url)).toBe(url.toLowerCase().startsWith("https://"));
        },
      ),
      { numRuns: 500 },
    );
  });
});
