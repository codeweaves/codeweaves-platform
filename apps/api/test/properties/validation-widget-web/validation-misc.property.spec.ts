/**
 * Properties of the shared validation package outside the theme:
 * contrast maths, page URL cleaning, chat limits, usage dates, organization
 * and agent fields, and the pipe that turns a schema into a 400.
 */
import fc from "fast-check";
import { BadRequestException } from "@nestjs/common";
import {
  CONTRAST_THRESHOLDS,
  MAX_CHAT_INPUT_LENGTH,
  ORGANIZATION_NAME_MAX_LENGTH,
  ORGANIZATION_NAME_MIN_LENGTH,
  PAGE_URL_KEPT_PARAMS,
  PAGE_URL_MAX_LENGTH,
  USAGE_MAX_RANGE_DAYS,
  allowedDomainsSchema,
  checkContrast,
  contrastRatio,
  createOrganizationSchema,
  domainSchema,
  handoverEmailRecipientsSchema,
  resolveUsageRange,
  sanitizePageUrl,
  sendMessageSchema,
  suggestAccessible,
  supportedLanguagesSchema,
  updateAgentSchema,
  updateDataFieldsSchema,
  updateOrganizationSchema,
  usageQuerySchema,
  type ContrastLevel,
} from "@repo/validation";
import { MAX_CHAT_INPUT_LENGTH as WIDGET_LIMIT } from "@repo/validation/chat-limits";
import { ZodValidationPipe } from "../../../src/pipes/zod-validation.pipe";
import { mapResponseError } from "../../../../widget/src/services/api-errors";
import { isDomainAllowed } from "../../../../widget/src/utils/domain-validator";
import { alphaHex, hex6, hexDigits, parseableHex } from "./theme-arbitraries";

const RUNS = { numRuns: 200 };
const LEVELS = Object.keys(CONTRAST_THRESHOLDS) as ContrastLevel[];
const level = fc.constantFrom(...LEVELS);

const channels = (hex: string): [number, number, number] => {
  const h = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
};

describe("contrast (WCAG 2.1)", () => {
  it("[invariant] the ratio is symmetric, lies in 1..21, and is 1 for a colour against itself", () => {
    fc.assert(
      fc.property(parseableHex, parseableHex, (a, b) => {
        const ab = contrastRatio(a, b)!;
        expect(ab).toBe(contrastRatio(b, a));
        expect(ab).toBeGreaterThanOrEqual(1);
        expect(ab).toBeLessThanOrEqual(21);
        expect(contrastRatio(a, a)).toBe(1);
      }),
      { numRuns: 1000 },
    );
    expect(contrastRatio("#000", "#fff")).toBeCloseTo(21, 10);
  });

  it("[invariant] #rgb, #rrggbb, upper or lower case, with or without the hash, all mean the same colour", () => {
    fc.assert(
      fc.property(hexDigits(3), parseableHex, (short, other) => {
        const long = [...short].map((c) => c + c).join("");
        const reference = contrastRatio(`#${long}`, other);
        for (const form of [
          short,
          `#${short}`,
          long,
          long.toUpperCase(),
          `#${long.toLowerCase()}`,
          ` #${short} `,
        ]) {
          expect(contrastRatio(form, other)).toBe(reference);
        }
      }),
      RUNS,
    );
  });

  it("[invariant] an unparseable colour (alpha hex, a name, rgb()) gives null from every function, never a wrong number", () => {
    const bad = fc.oneof(
      alphaHex,
      fc.constantFrom("red", "rgb(0,0,0)", "", "#", "#12", "#12345", "#gggggg"),
      fc
        .string({ maxLength: 10 })
        .filter((s) => !/^\s*#?([0-9a-f]{3}|[0-9a-f]{6})\s*$/i.test(s)),
    );
    fc.assert(
      fc.property(bad, parseableHex, level, (junk, ok, l) => {
        expect(contrastRatio(junk, ok)).toBeNull();
        expect(contrastRatio(ok, junk)).toBeNull();
        expect(checkContrast(junk, ok, l)).toBeNull();
        expect(checkContrast(ok, junk, l)).toBeNull();
        expect(suggestAccessible(junk, ok, l)).toBeNull();
        expect(suggestAccessible(ok, junk, l)).toBeNull();
      }),
      RUNS,
    );
  });

  it("[invariant] checkContrast: passes exactly when the shown 2-decimal ratio reaches the level, and a pass for body text is a pass for large text and UI", () => {
    fc.assert(
      fc.property(parseableHex, parseableHex, level, (fg, bg, l) => {
        const result = checkContrast(fg, bg, l)!;
        expect(result.required).toBe(CONTRAST_THRESHOLDS[l]);
        expect(result.ratio).toBe(Math.round(result.ratio * 100) / 100);
        expect(result.passes).toBe(result.ratio >= result.required);
        if (checkContrast(fg, bg, "text")!.passes) {
          expect(checkContrast(fg, bg, "large")!.passes).toBe(true);
          expect(checkContrast(fg, bg, "ui")!.passes).toBe(true);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("[fix 8cd765e] the suggested colour always exists, is a #RRGGBB colour, and really passes the level it was asked for", () => {
    fc.assert(
      fc.property(parseableHex, parseableHex, level, (fg, bg, l) => {
        const suggestion = suggestAccessible(fg, bg, l);
        expect(suggestion).toMatch(/^#[0-9A-F]{6}$/);
        expect(checkContrast(suggestion!, bg, l)!.passes).toBe(true);
        expect(contrastRatio(suggestion!, bg)!).toBeGreaterThanOrEqual(
          CONTRAST_THRESHOLDS[l],
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("[fix 8cd765e] the suggestion keeps the colour when it already passes, and otherwise moves every channel the same way (darker, or lighter)", () => {
    fc.assert(
      fc.property(hex6, hex6, level, (fg, bg, l) => {
        const suggestion = suggestAccessible(fg, bg, l)!;
        const before = channels(fg);
        const after = channels(suggestion);
        if (contrastRatio(fg, bg)! >= CONTRAST_THRESHOLDS[l]) {
          expect(suggestion).toBe(fg.toUpperCase());
        }
        const darker = after.every((v, i) => v <= before[i]!);
        const lighter = after.every((v, i) => v >= before[i]!);
        expect(darker || lighter).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it("[proved: exhaustive] against each of the 256 grey backgrounds, black or near-white (#FCFCFC, the lightest suggestion) clears body-text contrast, so a suggestion always exists there", () => {
    for (let v = 0; v < 256; v++) {
      const bg = `#${v.toString(16).padStart(2, "0").repeat(3)}`;
      const best = Math.max(
        contrastRatio("#000000", bg)!,
        contrastRatio("#FCFCFC", bg)!,
      );
      expect(best).toBeGreaterThanOrEqual(CONTRAST_THRESHOLDS.text);
      for (const fg of ["#000000", "#808080", "#ffffff", "#3b82f6"]) {
        for (const l of LEVELS) {
          const s = suggestAccessible(fg, bg, l);
          expect(s).not.toBeNull();
          expect(checkContrast(s!, bg, l)!.passes).toBe(true);
        }
      }
    }
  });
});

describe("sanitizePageUrl (ADR-0020)", () => {
  const SECRET = "S3CR3T";
  const host = fc.constantFrom("shop.com", "a.example.co.in", "localhost:3000");
  const path = fc
    .array(fc.constantFrom("pricing", "a b", "é", "%20", "x.html", ""), {
      maxLength: 4,
    })
    .map((p) => (p.length ? `/${p.join("/")}` : ""));
  const utmKey = fc
    .constantFrom(...PAGE_URL_KEPT_PARAMS)
    .chain((k) => fc.constantFrom(k, k.toUpperCase(), `Utm${k.slice(3)}`));
  const param = fc.oneof(
    fc
      .tuple(utmKey, fc.constantFrom("google", "spring sale", "a&b", ""))
      .map(([k, v]) => ({ k, v, kept: true })),
    fc
      .constantFrom(
        "token",
        "email",
        "reset",
        "utm_sourcex",
        "xutm_source",
        "q",
      )
      .map((k) => ({ k, v: SECRET, kept: false })),
  );
  const pageUrl = fc
    .record({
      scheme: fc.constantFrom("http", "https", "HTTPS"),
      creds: fc.constantFrom("", `user:${SECRET}@`, `${SECRET}@`),
      host,
      path,
      params: fc.array(param, { maxLength: 6 }),
      fragment: fc.constantFrom("", `#${SECRET}`, `#/reset?token=${SECRET}`),
    })
    .map((p) => ({
      ...p,
      raw: `${p.scheme}://${p.creds}${p.host}${p.path}${
        p.params.length
          ? `?${p.params.map((q) => `${q.k}=${encodeURIComponent(q.v)}`).join("&")}`
          : ""
      }${p.fragment}`,
    }));

  it("[invariant] a cleaned page URL keeps origin, path and campaign tags, and never credentials, other parameters or the fragment", () => {
    fc.assert(
      fc.property(pageUrl, (p) => {
        const clean = sanitizePageUrl(p.raw);
        expect(clean).not.toBeNull();
        expect(clean).not.toContain(SECRET);
        const url = new URL(clean!);
        expect(url.username + url.password + url.hash).toBe("");
        expect(url.host).toBe(p.host);
        expect(url.pathname).toBe(new URL(p.raw).pathname);
        // Campaign tags: all of them, in order, with their values.
        expect([...url.searchParams]).toEqual(
          p.params.filter((q) => q.kept).map((q) => [q.k, q.v]),
        );
      }),
      { numRuns: 500 },
    );
  });

  it("[invariant] cleaning is idempotent: a stored value cleaned again is unchanged", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          pageUrl.map((p) => p.raw),
          fc.webUrl({ withQueryParameters: true, withFragments: true }),
        ),
        (raw) => {
          const once = sanitizePageUrl(raw);
          if (once !== null) expect(sanitizePageUrl(once)).toBe(once);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] anything that is not an http(s) URL, or cleans to more than the column holds, becomes null; a non-null result always fits and is http(s)", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.constantFrom(
            "javascript:alert(1)",
            "data:text/html,x",
            "file:///etc/passwd",
            "ftp://a.b/c",
            "about:blank",
            "/relative",
            "shop.com/pricing",
            `https://a.b/${"x".repeat(PAGE_URL_MAX_LENGTH)}`,
          ),
          fc.webUrl({ validSchemes: ["http", "https", "ftp", "ws", "file"] }),
        ),
        (raw) => {
          const clean = sanitizePageUrl(raw);
          if (clean === null) return;
          expect(typeof raw).toBe("string");
          expect(clean).toMatch(/^https?:\/\//);
          expect(clean.length).toBeLessThanOrEqual(PAGE_URL_MAX_LENGTH);
        },
      ),
      { numRuns: 500 },
    );
    for (const bad of ["javascript:alert(1)", "ftp://a.b/c", "", 5, null]) {
      expect(sanitizePageUrl(bad)).toBeNull();
    }
  });

  it("[invariant] the page URL can never fail a visitor's message: any value there leaves the rest of the request valid", () => {
    fc.assert(
      fc.property(fc.anything(), (pageUrlValue) => {
        const result = sendMessageSchema.safeParse({
          chatInput: "hello",
          agentId: "agent-1",
          pageUrl: pageUrlValue,
        });
        expect(result.success).toBe(true);
        const kept = result.data!.pageUrl;
        expect(kept === undefined || kept === pageUrlValue).toBe(true);
        if (typeof pageUrlValue !== "string" || pageUrlValue.length > 8192) {
          expect(kept).toBeUndefined();
        }
      }),
      RUNS,
    );
  });
});

describe("chat message limit", () => {
  it("[fix 825fad2] the API accepts a message exactly when it has 1 to MAX_CHAT_INPUT_LENGTH characters, the same number the widget counts against", () => {
    expect(WIDGET_LIMIT).toBe(MAX_CHAT_INPUT_LENGTH);
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: MAX_CHAT_INPUT_LENGTH * 2 }),
          fc.integer({
            min: MAX_CHAT_INPUT_LENGTH - 3,
            max: MAX_CHAT_INPUT_LENGTH + 3,
          }),
        ),
        fc.constantFrom("x", "é", "न", " "),
        (length, unit) => {
          const chatInput = unit.repeat(length);
          expect(
            sendMessageSchema.safeParse({ chatInput, agentId: "a" }).success,
          ).toBe(length >= 1 && length <= WIDGET_LIMIT);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("[fix 825fad2] an over-long message is refused with a field message that names the limit, and the widget shows the visitor exactly that message", async () => {
    const pipe = new ZodValidationPipe(sendMessageSchema);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 500 }), async (extra) => {
        let body: unknown;
        try {
          pipe.transform({
            chatInput: "x".repeat(MAX_CHAT_INPUT_LENGTH + extra),
            agentId: "a",
          });
        } catch (e) {
          body = (e as BadRequestException).getResponse();
        }
        const shown = await mapResponseError({
          status: 400,
          json: () => Promise.resolve(body),
        } as unknown as Response);
        expect(shown.userMessage).toBe(
          `Message must be at most ${MAX_CHAT_INPUT_LENGTH} characters`,
        );
        expect(shown.retryable).toBe(false);
      }),
      { numRuns: 30 },
    );
  });
});

describe("ZodValidationPipe", () => {
  it("[invariant] for any JSON body the pipe either returns exactly what the schema parses, or throws a 400 that lists one entry per schema issue; nothing else", () => {
    const pipe = new ZodValidationPipe(sendMessageSchema);
    const body = fc.oneof(
      fc.jsonValue(),
      fc.record(
        {
          chatInput: fc.oneof(fc.string(), fc.integer(), fc.constant("")),
          agentId: fc.oneof(fc.string(), fc.constant(null)),
          sessionId: fc.oneof(fc.string(), fc.string({ minLength: 129 })),
          source: fc.constantFrom("DEMO", "WIDGET", "WHATSAPP", "SMS"),
          recentHistory: fc.array(
            fc.record({
              role: fc.constantFrom("user", "assistant", "system"),
              content: fc.string(),
            }),
            { maxLength: 3 },
          ),
        },
        { requiredKeys: [] },
      ),
    );
    fc.assert(
      fc.property(body, (value) => {
        const parsed = sendMessageSchema.safeParse(value);
        if (parsed.success) {
          expect(pipe.transform(value)).toEqual(parsed.data);
          return;
        }
        let thrown: unknown;
        try {
          pipe.transform(value);
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(BadRequestException);
        const response = (thrown as BadRequestException).getResponse() as {
          message: string;
          errors: { field: string; message: string }[];
        };
        expect(response.message).toBe("Validation failed");
        expect(response.errors).toEqual(
          parsed.error.issues.map((i) => ({
            field: i.path.join("."),
            message: i.message,
          })),
        );
        expect(response.errors.length).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });
});

describe("usage report dates", () => {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const isRealDay = (y: number, m: number, d: number): boolean => {
    if (m < 1 || m > 12 || d < 1) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return (
      d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!
    );
  };
  const accepts = (from: string, to: string): boolean =>
    usageQuerySchema.safeParse({ from, to }).success;

  it("[fix 97bfb0d] a date is accepted exactly when it names a real calendar day; an impossible one is never rolled over", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1970, max: 2400 }),
        fc.integer({ min: 0, max: 13 }),
        fc.integer({ min: 0, max: 32 }),
        fc.boolean(),
        (y, m, d, asDateTime) => {
          const day = `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
          // A date-time `to` is an exclusive bound, so end the range later
          // the same day; a date-only `to` covers its whole day.
          const from = asDateTime ? `${day}T10:30:00+05:30` : day;
          const to = asDateTime ? `${day}T23:59Z` : day;
          expect(accepts(from, to)).toBe(isRealDay(y, m, d));
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("[proved: exhaustive] every month/day combination 00-00 to 13-32 in a common year, a leap year, 1900-style century year and a 400-year, is accepted exactly when real", () => {
    for (const y of [2025, 2024, 2100, 2000]) {
      for (let m = 0; m <= 13; m++) {
        for (let d = 0; d <= 32; d++) {
          const day = `${y}-${pad(m)}-${pad(d)}`;
          expect([day, accepts(day, day)]).toEqual([day, isRealDay(y, m, d)]);
        }
      }
    }
  });

  it("[invariant] a date range is accepted exactly when it is not backwards and covers at most USAGE_MAX_RANGE_DAYS whole days; it resolves to a half-open interval of whole UTC days", () => {
    const dayNumber = fc.integer({ min: 18000, max: 22000 });
    fc.assert(
      fc.property(
        dayNumber,
        fc.oneof(
          fc.integer({ min: -5, max: 5 }),
          fc.integer({ min: 360, max: 372 }),
          fc.integer({ min: -400, max: 800 }),
        ),
        (start, span) => {
          const iso = (n: number) =>
            new Date(n * 86_400_000).toISOString().slice(0, 10);
          const from = iso(start);
          const to = iso(start + span);
          const days = span + 1; // a date-only `to` covers that whole day
          expect(accepts(from, to)).toBe(
            days >= 1 && days <= USAGE_MAX_RANGE_DAYS,
          );
          const range = resolveUsageRange(from, to);
          expect(range.start.getTime()).toBe(start * 86_400_000);
          expect(range.end.getTime() - range.start.getTime()).toBe(
            days * 86_400_000,
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] a time without an explicit offset is refused, whatever the date", () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date("2000-01-01"),
          max: new Date("2100-01-01"),
          noInvalidDate: true,
        }),
        (date) => {
          const local = date.toISOString().replace("Z", "");
          expect(accepts(local, local)).toBe(false);
          expect(accepts(local.slice(0, 16), local.slice(0, 16))).toBe(false);
        },
      ),
      RUNS,
    );
  });
});

describe("organization and agent fields", () => {
  it("[fix 062e871] an organization name is accepted exactly when its trimmed length is within the limits, and is stored trimmed, on create and on rename", () => {
    const name = fc
      .tuple(
        fc.constantFrom("", " ", "   ", "\t"),
        fc.integer({ min: 0, max: ORGANIZATION_NAME_MAX_LENGTH + 5 }),
        fc.constantFrom("", " ", "  \n"),
      )
      .map(([lead, n, trail]) => lead + "n".repeat(n) + trail);
    fc.assert(
      fc.property(name, (raw) => {
        const length = raw.trim().length;
        const ok =
          length >= ORGANIZATION_NAME_MIN_LENGTH &&
          length <= ORGANIZATION_NAME_MAX_LENGTH;
        const created = createOrganizationSchema.safeParse({ name: raw });
        const renamed = updateOrganizationSchema.safeParse({ name: raw });
        expect(created.success).toBe(ok);
        expect(renamed.success).toBe(ok);
        if (created.success) expect(created.data.name).toBe(raw.trim());
        if (renamed.success) expect(renamed.data.name).toBe(raw.trim());
      }),
      { numRuns: 500 },
    );
  });

  it("[fix 062e871] the connected message is null or a non-blank line within its limit; the greeting may be empty but not over its limit", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 200 }),
          fc.constantFrom("", " ", "\n\t "),
        ),
        fc.integer({ min: 0, max: 600 }),
        (label, greetingLength) => {
          const trimmed = label.trim();
          const parsed = updateAgentSchema.safeParse({
            humanConnectedLabel: label,
          });
          expect(parsed.success).toBe(
            trimmed.length >= 1 && trimmed.length <= 160,
          );
          if (parsed.success) {
            expect(parsed.data.humanConnectedLabel).toBe(trimmed);
          }
          expect(
            updateAgentSchema.safeParse({
              welcomeMessage: "g".repeat(greetingLength),
            }).success,
          ).toBe(greetingLength <= 500);
        },
      ),
      { numRuns: 300 },
    );
    expect(
      updateAgentSchema.safeParse({ humanConnectedLabel: null }).success,
    ).toBe(true);
  });

  it("[fix 575cd4b] an agent PATCH never invents a list: a list field that was not sent is absent from the parsed body", () => {
    const lists = [
      "allowedDomains",
      "categoryKeywords",
      "supportedLanguages",
      "fallbackPhrases",
      "handoverEmailRecipients",
    ] as const;
    fc.assert(
      fc.property(
        fc.subarray([...lists]),
        fc.string({ minLength: 2, maxLength: 20 }),
        (sent, name) => {
          const body: Record<string, unknown> = { name };
          for (const key of sent) body[key] = [];
          const parsed = updateAgentSchema.parse(body) as Record<
            string,
            unknown
          >;
          expect(Object.keys(parsed).sort()).toEqual(Object.keys(body).sort());
        },
      ),
      RUNS,
    );
  });

  it("[invariant] handover recipients come out trimmed, lower-case and without duplicates, and parsing the result again changes nothing", () => {
    const email = fc
      .tuple(
        fc.constantFrom("ops", "Sales", "A.B", "x+tag"),
        fc.constantFrom("example.com", "Example.COM", "mail.co.in"),
        fc.constantFrom("", " ", "  "),
      )
      .map(([l, d, pad]) => `${pad}${l}@${d}${pad}`);
    fc.assert(
      fc.property(fc.array(email, { maxLength: 20 }), (emails) => {
        const out = handoverEmailRecipientsSchema.parse(emails);
        expect(out).toEqual([
          ...new Set(emails.map((e) => e.trim().toLowerCase())),
        ]);
        expect(handoverEmailRecipientsSchema.parse(out)).toEqual(out);
      }),
      RUNS,
    );
  });

  it("[invariant] duplicate languages and duplicate data-field keys are refused; unique ones are accepted", () => {
    const langs = ["en", "hi", "mr"];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...langs), { maxLength: 5 }),
        fc.array(fc.constantFrom("email", "phone", "order_id"), {
          maxLength: 5,
        }),
        (languages, keys) => {
          expect(supportedLanguagesSchema.safeParse(languages).success).toBe(
            new Set(languages).size === languages.length,
          );
          expect(
            updateDataFieldsSchema.safeParse({
              fields: keys.map((key) => ({ key, label: key })),
            }).success,
          ).toBe(new Set(keys).size === keys.length);
        },
      ),
      RUNS,
    );
  });
});

describe("allowed domain entries", () => {
  const typed = fc
    .tuple(
      fc.constantFrom("", "  "),
      fc.constantFrom("", "http://", "https://", "HTTPS://"),
      fc.constantFrom("", "*."),
      fc.constantFrom("example.com", "Shop.Example.co.in", "localhost"),
      fc.constantFrom("", "/", "/pricing", "/a/b?c=d"),
      fc.constantFrom("", " "),
    )
    .map((parts) => ({
      raw: parts.join(""),
      wildcard: parts[2],
      host: parts[3],
    }));

  it("[invariant] what an owner pastes (a URL, any case, a path, spaces) is stored as the bare lower-case host, wildcard kept, and storing it again changes nothing", () => {
    fc.assert(
      fc.property(typed, ({ raw, wildcard, host }) => {
        const stored = domainSchema.parse(raw);
        expect(stored).toBe(`${wildcard}${host.toLowerCase()}`);
        expect(domainSchema.parse(stored)).toBe(stored);
      }),
      RUNS,
    );
  });

  it("[invariant] the stored form of a pasted site address is one the widget then accepts for that site", () => {
    fc.assert(
      fc.property(typed, ({ raw, host }) => {
        const stored = allowedDomainsSchema.parse([raw]);
        expect(isDomainAllowed(host, stored)).toBe(true);
      }),
      RUNS,
    );
  });

  // domainSchema checks "Domain cannot be empty" BEFORE it strips the scheme,
  // path and spaces (index.ts:264-275), so an entry that is only a scheme, a
  // slash or spaces is accepted and stored as "". The agent then shows a
  // saved allowed domain, while the widget skips blank entries and loads on
  // no website at all. Expected: the entry is refused, like "".
  it.failing(
    "[counterexample] an allowed-domain entry is never stored empty",
    () => {
      const storedEmpty = ["https://", "/", " "].filter((raw) => {
        const parsed = domainSchema.safeParse(raw);
        return parsed.success && parsed.data === "";
      });
      // expected: none. actual: all three.
      expect(storedEmpty).toEqual([]);
    },
  );
});
