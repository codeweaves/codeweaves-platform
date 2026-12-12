import fc from "fast-check";
import { consentConfigSchema, type ConsentConfig } from "@repo/validation";
import {
  computeNoticeHash,
  consentAuditView,
  isNoticeActive,
  publicNoticeView,
  readConsentConfig,
  requiresConsent,
  withNormalizedConsent,
} from "@/utils/consent-notice";
import { detectFallback } from "@/utils/fallback-detection";
import { generateSlug, generateUniqueSlug } from "@/utils/slug";

const NUM_RUNS = 200;

describe("slug properties", () => {
  const name = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.string({
      unit: fc.constantFrom(
        ..."abcXYZ019 -_&!.'/".split(""),
        "\t",
        "é",
        "Ñ",
        "İ",
        "ß",
        "名",
      ),
      maxLength: 30,
    }),
  );
  const slugOf = (value: string): string | null => {
    try {
      return generateSlug(value);
    } catch {
      return null;
    }
  };

  it("[invariant] a slug is lowercase a-z and 0-9 words joined by single hyphens, with no hyphen at either end, and is never longer than the name", () => {
    fc.assert(
      fc.property(name, (value) => {
        const slug = slugOf(value);
        if (slug === null) return;
        expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(slug.length).toBeLessThanOrEqual(value.normalize("NFD").length);
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[invariant] slugging a slug changes nothing", () => {
    fc.assert(
      fc.property(name, (value) => {
        const slug = slugOf(value);
        if (slug !== null) expect(generateSlug(slug)).toBe(slug);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a name is refused exactly when it holds no ASCII letter or digit once accents are stripped; otherwise a slug is always produced", () => {
    fc.assert(
      fc.property(name, (value) => {
        const hasAlnum = /[a-z0-9]/i.test(
          value.normalize("NFD").replace(/[̀-ͯ]/g, ""),
        );
        expect(slugOf(value) !== null).toBe(hasAlnum);
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[invariant] case, accents, punctuation and spacing do not change the slug: names that differ only in those get the same one", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.string({
            unit: fc.constantFrom(..."abcdefxyz0123".split("")),
            minLength: 1,
            maxLength: 6,
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.constantFrom(" ", "  ", " - ", "-", "\t", " & ", "! "),
        fc.boolean(),
        (words, separator, upper) => {
          const plain = words.join(" ");
          const noisy = ` ${words
            .map((w) => (upper ? w.toUpperCase() : w))
            .join(separator)}!! `;
          expect(generateSlug(noisy)).toBe(generateSlug(plain));
          expect(generateSlug(plain)).toBe(words.join("-"));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a unique slug is the base slug plus a hyphen and six lowercase hex characters, so it is itself a valid slug", () => {
    fc.assert(
      fc.property(name, (value) => {
        const base = slugOf(value);
        if (base === null) return;
        const unique = generateUniqueSlug(base);
        expect(unique.startsWith(`${base}-`)).toBe(true);
        expect(unique.slice(base.length + 1)).toMatch(/^[0-9a-f]{6}$/);
        expect(generateSlug(unique)).toBe(unique);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("fallback detection properties", () => {
  const phrase = fc.string({
    unit: fc.constantFrom(..."abcdefghij klmnop.,!?'".split("")),
    minLength: 1,
    maxLength: 60,
  });
  const phrases = fc.array(phrase, { minLength: 1, maxLength: 3 });
  const blank = (s: string) => s.trim() === "";

  it("[invariant] the score is null exactly when there is nothing to compare (no phrases, only blank phrases, or a blank reply); otherwise it lies between 0 and 1 with at most three decimals", () => {
    fc.assert(
      fc.property(
        fc.oneof(phrase, fc.constantFrom("", "   ", "\n")),
        fc.oneof(
          phrases,
          fc.constantFrom<string[] | null | undefined>([], null, undefined, [
            " ",
            "",
          ]),
        ),
        (reply, list) => {
          const result = detectFallback(reply, list);
          const nothing = !list || list.every(blank) || blank(reply);
          expect(result.couldntAnswerScore === null).toBe(nothing);
          expect(result.couldntAnswer === null).toBe(nothing);
          if (result.couldntAnswerScore !== null) {
            expect(result.couldntAnswerScore).toBeGreaterThanOrEqual(0);
            expect(result.couldntAnswerScore).toBeLessThanOrEqual(1);
            expect(Number(result.couldntAnswerScore.toFixed(3))).toBe(
              result.couldntAnswerScore,
            );
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a reply that is one of the phrases, whatever its case or spacing, is always a fallback with score 1", () => {
    fc.assert(
      fc.property(
        phrases,
        fc.nat(2),
        fc.boolean(),
        fc.constantFrom("", " ", "\n  "),
        (list, pick, upper, pad) => {
          const chosen = list[pick % list.length]!;
          fc.pre(!blank(chosen));
          const reply =
            pad +
            (upper ? chosen.toUpperCase() : chosen).replace(/ /g, "  ") +
            pad;
          expect(detectFallback(reply, list)).toEqual({
            couldntAnswer: true,
            couldntAnswerScore: 1,
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] the flag follows the score: flagged replies score at least 0.7, unflagged ones at most 0.7, and a reply over 1.5 times the longest phrase is a real answer with score 0", () => {
    fc.assert(
      fc.property(phrase, phrases, (reply, list) => {
        const result = detectFallback(reply, list);
        if (result.couldntAnswer === true)
          expect(result.couldntAnswerScore).toBeGreaterThanOrEqual(0.7);
        if (result.couldntAnswer === false)
          expect(result.couldntAnswerScore).toBeLessThanOrEqual(0.7);
        const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
        const longest = Math.max(...list.map((p) => norm(p).length));
        if (longest > 0 && norm(reply).length > longest * 1.5) {
          expect(result).toEqual({
            couldntAnswer: false,
            couldntAnswerScore: 0,
          });
        }
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[invariant] the verdict does not depend on phrase order, and configuring one more phrase never lowers the score or un-flags a fallback", () => {
    fc.assert(
      fc.property(phrase, phrases, phrase, (reply, list, extra) => {
        const base = detectFallback(reply, list);
        expect(detectFallback(reply, [...list].reverse())).toEqual(base);
        const more = detectFallback(reply, [...list, extra]);
        if (base.couldntAnswerScore !== null) {
          expect(more.couldntAnswerScore!).toBeGreaterThanOrEqual(
            base.couldntAnswerScore,
          );
          if (base.couldntAnswer) expect(more.couldntAnswer).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("consent notice properties", () => {
  const text = (max: number) =>
    fc
      .string({ minLength: 1, maxLength: max })
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  const config: fc.Arbitrary<ConsentConfig> = fc
    .record({
      enabled: fc.boolean(),
      mode: fc.constantFrom("notice" as const, "consent" as const),
      noticeText: text(80),
      linkText: text(40),
      privacyPolicyUrl: fc.constantFrom(
        "",
        "https://example.com/privacy",
        "https://shop.example/p?x=1",
      ),
      buttonLabel: text(30),
      withdrawLabel: text(40),
      textColor: fc.constantFrom("#6b7280", "#000000"),
      linkColor: fc.constantFrom("#2563eb", "#ffffff"),
    })
    .map((raw) => consentConfigSchema.parse(raw));

  it("[proved: exhaustive] over enabled x policy link x mode: the notice is live only when it is on and has a link, and consent is required only when the notice is live in consent mode", () => {
    const base = consentConfigSchema.parse({});
    for (const enabled of [true, false]) {
      for (const privacyPolicyUrl of ["", "https://example.com/privacy"]) {
        for (const mode of ["notice", "consent"] as const) {
          const c = { ...base, enabled, privacyPolicyUrl, mode };
          const live = enabled && privacyPolicyUrl !== "";
          expect(isNoticeActive(c)).toBe(live);
          expect(requiresConsent(c)).toBe(live && mode === "consent");
          // Consent can never be demanded for a notice the visitor cannot see.
          if (requiresConsent(c)) expect(isNoticeActive(c)).toBe(true);
        }
      }
    }
  });

  it("[invariant] the notice hash is the same exactly when the four things a visitor sees (text, link text, link, button) are the same; colours, mode, on/off and the opt-out label never change it", () => {
    fc.assert(
      fc.property(config, config, (a, b) => {
        const seen = (c: ConsentConfig) => [
          c.noticeText,
          c.linkText,
          c.privacyPolicyUrl,
          c.buttonLabel,
        ];
        const sameWording = JSON.stringify(seen(a)) === JSON.stringify(seen(b));
        expect(computeNoticeHash(a) === computeNoticeHash(b)).toBe(sameWording);

        const restyled: ConsentConfig = {
          ...a,
          enabled: b.enabled,
          mode: b.mode,
          textColor: b.textColor,
          linkColor: b.linkColor,
          withdrawLabel: b.withdrawLabel,
        };
        expect(computeNoticeHash(restyled)).toBe(computeNoticeHash(a));
        expect(computeNoticeHash(a)).toMatch(/^[0-9a-f]{64}$/);
        expect(consentAuditView(a).noticeHash).toBe(computeNoticeHash(a));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] moving characters between the visible fields changes the hash (the fields are hashed separately, not glued together)", () => {
    fc.assert(
      fc.property(config, text(10), (c, moved) => {
        const a = {
          ...c,
          noticeText: `${c.noticeText}${moved}`,
          linkText: "x",
        };
        const b = { ...c, noticeText: c.noticeText, linkText: `${moved}x` };
        expect(computeNoticeHash(a)).not.toBe(computeNoticeHash(b));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] reading the consent section of any stored value never throws and always yields a complete, schema-valid config; a stored valid section is returned as saved", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.record({ consent: fc.anything() }),
          config.map((consent) => ({ consent, other: 1 })),
        ),
        (stored) => {
          const read = readConsentConfig(stored);
          expect(consentConfigSchema.parse(read)).toEqual(read);
          const section =
            stored && typeof stored === "object"
              ? (stored as { consent?: unknown }).consent
              : undefined;
          const parsed = consentConfigSchema.safeParse(section ?? {});
          expect(read).toEqual(
            parsed.success ? parsed.data : consentConfigSchema.parse({}),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a section that fails validation never leaves consent switched on: the fallback is the disabled default", () => {
    fc.assert(
      fc.property(fc.anything(), (consent) => {
        fc.pre(!consentConfigSchema.safeParse(consent ?? {}).success);
        const read = readConsentConfig({ consent });
        expect(read.enabled).toBe(false);
        expect(requiresConsent(read)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] normalising a stored theme keeps every other key, fills the consent section completely, is unchanged by a second pass, and the widget view shows exactly the wording that is hashed", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom("header", "bubble", "branding"),
          fc.jsonValue(),
        ),
        fc.option(
          fc.record(
            {
              enabled: fc.boolean(),
              noticeText: text(60),
              privacyPolicyUrl: fc.constantFrom("", "https://example.com/p"),
            },
            { requiredKeys: [] },
          ),
          { nil: undefined },
        ),
        (others, partialConsent) => {
          const stored =
            partialConsent === undefined
              ? others
              : { ...others, consent: partialConsent };
          const once = withNormalizedConsent(stored) as Record<string, unknown>;
          for (const [key, value] of Object.entries(others))
            expect(once[key]).toEqual(value);
          const consent = once.consent as ConsentConfig;
          expect(consentConfigSchema.parse(consent)).toEqual(consent);
          expect(withNormalizedConsent(once)).toEqual(once);

          const view = publicNoticeView(consent);
          expect(
            computeNoticeHash({ ...consentConfigSchema.parse({}), ...view }),
          ).toBe(computeNoticeHash(consent));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a non-object theme (null, a string, a number) is passed through untouched", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string(),
          fc.integer(),
          fc.boolean(),
        ),
        (stored) => {
          expect(withNormalizedConsent(stored)).toBe(stored);
        },
      ),
      { numRuns: 50 },
    );
  });
});
