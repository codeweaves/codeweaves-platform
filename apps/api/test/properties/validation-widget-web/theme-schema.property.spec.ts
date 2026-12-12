/**
 * Properties of the widget theme schema and the PATCH helpers
 * (packages/validation: theme.ts, patch.ts). ADR-0015 and ADR-0016.
 */
import fc from "fast-check";
import { z } from "zod";
import {
  BUBBLE_TEXT_MAX_LENGTH,
  agentAiConfigSchema,
  agentAiConfigUpdateSchema,
  consentConfigSchema,
  defaultWidgetTheme,
  handoverConfigSchema,
  partialWidgetThemeSchema,
  starterSchema,
  startersConfigSchema,
  widgetThemeSchema,
  type WidgetTheme,
} from "@repo/validation";
import {
  deepPatchOf,
  patchOf,
} from "../../../../../packages/validation/src/patch";
import { isSafeUrl } from "../../../../widget/src/utils/url";
import { patchOfTheme, themeAndPatch, validTheme } from "./theme-arbitraries";

const RUNS = { numRuns: 200 };
type Json = Record<string, unknown>;

/** Every `section.field` path present in a patch body. */
function leafPaths(patch: Json): string[] {
  return Object.entries(patch).flatMap(([section, value]) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value as Json).map((k) => `${section}.${k}`)
      : [section],
  );
}

const RADIUS_SECTIONS = [
  "icon",
  "header",
  "userMessage",
  "botMessage",
  "input",
  "sendButton",
] as const;

describe("widget theme schema", () => {
  it("[invariant] a generated valid theme parses to itself", () => {
    fc.assert(
      fc.property(validTheme, (theme) => {
        expect(widgetThemeSchema.parse(theme)).toEqual(theme);
      }),
      RUNS,
    );
  });

  it("[invariant] parse is idempotent: parse(parse(x)) equals parse(x), also for themes that predate handover and consent", () => {
    fc.assert(
      fc.property(
        validTheme,
        fc.boolean(),
        fc.boolean(),
        (theme, dropHandover, dropConsent) => {
          const old: Json = { ...theme };
          if (dropHandover) delete old.handover;
          if (dropConsent) delete old.consent;
          const once = widgetThemeSchema.parse(old);
          expect(widgetThemeSchema.parse(once)).toEqual(once);
        },
      ),
      RUNS,
    );
  });

  it("[proved: exhaustive] the default theme is valid and every section of it is a fixed point of its schema", () => {
    expect(widgetThemeSchema.parse(defaultWidgetTheme)).toEqual(
      defaultWidgetTheme,
    );
    expect(handoverConfigSchema.parse(defaultWidgetTheme.handover)).toEqual(
      defaultWidgetTheme.handover,
    );
    expect(consentConfigSchema.parse({})).toEqual(defaultWidgetTheme.consent);
    // The defaults a missing section gets are the default theme's own.
    const bare: Json = { ...defaultWidgetTheme };
    delete bare.handover;
    delete bare.consent;
    expect(widgetThemeSchema.parse(bare)).toEqual(defaultWidgetTheme);
  });

  it("[fix 5d548e1] every border radius accepts exactly the integers 0 to 50", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RADIUS_SECTIONS),
        fc.integer({ min: -20, max: 120 }),
        (section, radius) => {
          const theme = {
            ...defaultWidgetTheme,
            [section]: { ...defaultWidgetTheme[section], borderRadius: radius },
          };
          expect(widgetThemeSchema.safeParse(theme).success).toBe(
            radius >= 0 && radius <= 50,
          );
        },
      ),
      RUNS,
    );
  });

  it("[proved: exhaustive] border radius: all six sections agree on 0..50 for every integer in -5..60", () => {
    for (const section of RADIUS_SECTIONS) {
      for (let radius = -5; radius <= 60; radius++) {
        const theme = {
          ...defaultWidgetTheme,
          [section]: { ...defaultWidgetTheme[section], borderRadius: radius },
        };
        expect(widgetThemeSchema.safeParse(theme).success).toBe(
          radius >= 0 && radius <= 50,
        );
      }
    }
  });

  it("[fix 04bc74d] a starter is accepted exactly when its trimmed message has 1 to 80 characters, and at most 4 are kept", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (message) => {
        const trimmed = message.trim();
        const result = starterSchema.safeParse({ message });
        expect(result.success).toBe(
          trimmed.length >= 1 && trimmed.length <= 80,
        );
        if (result.success) expect(result.data.message).toBe(trimmed);
      }),
      RUNS,
    );
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 8 }), (count) => {
        const starters = Array.from({ length: count }, (_, i) => ({
          message: `Starter ${i}`,
        }));
        expect(startersConfigSchema.safeParse(starters).success).toBe(
          count <= 4,
        );
      }),
      { numRuns: 30 },
    );
  });

  it("[fix f2dbc62] a whitespace-only starter is refused by both the full and the PATCH schema", () => {
    const blank = fc
      .array(fc.constantFrom(" ", "\t", "\n", " ", " "), {
        maxLength: 20,
      })
      .map((c) => c.join(""));
    fc.assert(
      fc.property(blank, (message) => {
        expect(starterSchema.safeParse({ message }).success).toBe(false);
        expect(
          partialWidgetThemeSchema.safeParse({ starters: [{ message }] })
            .success,
        ).toBe(false);
      }),
      RUNS,
    );
  });

  it("[fix 062e871] bubble text is accepted exactly up to BUBBLE_TEXT_MAX_LENGTH characters, in a full save and in a PATCH", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: BUBBLE_TEXT_MAX_LENGTH * 2 }),
        (length) => {
          const text = "x".repeat(length);
          const ok = length <= BUBBLE_TEXT_MAX_LENGTH;
          expect(
            widgetThemeSchema.safeParse({
              ...defaultWidgetTheme,
              bubble: { ...defaultWidgetTheme.bubble, text },
            }).success,
          ).toBe(ok);
          expect(
            partialWidgetThemeSchema.safeParse({ bubble: { text } }).success,
          ).toBe(ok);
        },
      ),
      RUNS,
    );
  });

  it("[fix 7cb4fa4] a branding link or a privacy policy link the schema accepts is one the widget will render (https only)", () => {
    const hostile = fc.oneof(
      fc.webUrl({ validSchemes: ["http", "https", "ftp"] }),
      fc.constantFrom(
        "javascript:alert(1)",
        "JAVASCRIPT:alert(1)//https://x.com",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "http://example.com",
        " https://example.com",
        "//example.com",
        "HTTPS://EXAMPLE.COM/a",
      ),
      fc.string({ maxLength: 40 }),
    );
    fc.assert(
      fc.property(hostile, (url) => {
        // Judged on what is stored: zod trims a URL it accepts.
        const branding = widgetThemeSchema.safeParse({
          ...defaultWidgetTheme,
          branding: { ...defaultWidgetTheme.branding, linkUrl: url, logo: url },
        });
        if (branding.success) {
          expect(isSafeUrl(branding.data.branding.linkUrl)).toBe(true);
          expect(isSafeUrl(branding.data.branding.logo ?? "")).toBe(true);
        }
        const consent = consentConfigSchema.safeParse({
          privacyPolicyUrl: url,
        });
        if (consent.success && consent.data.privacyPolicyUrl !== "") {
          expect(isSafeUrl(consent.data.privacyPolicyUrl)).toBe(true);
        }
        const patch = partialWidgetThemeSchema.safeParse({
          branding: { linkUrl: url },
        });
        if (patch.success) {
          expect(isSafeUrl(patch.data.branding?.linkUrl ?? "")).toBe(true);
        }
      }),
      RUNS,
    );
  });

  // The schema comment on httpsUrlString states the rule: "a value that
  // validates here is one the widget will actually render". The header logo is
  // rendered behind the same isSafeUrl gate (ChatWidgetSurface.tsx:928) but is
  // validated with plain z.string().url() (theme.ts:55), so an http:// logo is
  // saved with a 200 and then silently not shown.
  it.failing(
    "[counterexample] a header logo URL the schema accepts is one the widget will render",
    () => {
      const logoUrl = "http://example.com/logo.png";
      const parsed = widgetThemeSchema.safeParse({
        ...defaultWidgetTheme,
        header: { ...defaultWidgetTheme.header, logoUrl },
      });
      // expected: rejected, or rendered. actual: accepted and not rendered.
      expect(parsed.success && !isSafeUrl(logoUrl)).toBe(false);
    },
  );
});

describe("theme PATCH schema (ADR-0016)", () => {
  it("[fix d691dec] a PATCH carries exactly the keys it sent: no section or field default is filled in", () => {
    fc.assert(
      fc.property(
        validTheme.chain((t) => patchOfTheme(t)),
        (patch) => {
          const parsed = partialWidgetThemeSchema.parse(patch) as Json;
          expect(parsed).toEqual(patch);
          expect(leafPaths(parsed).sort()).toEqual(leafPaths(patch).sort());
        },
      ),
      RUNS,
    );
  });

  it("[fix 186d666] the empty PATCH parses to the empty object, and one handover or consent field parses to that field alone", () => {
    expect(partialWidgetThemeSchema.parse({})).toEqual({});
    const sectionField = fc
      .constantFrom("handover", "consent")
      .chain((s) =>
        fc
          .constantFrom(
            ...Object.keys(defaultWidgetTheme[s as "handover" | "consent"]),
          )
          .map((f) => [s, f] as const),
      );
    fc.assert(
      fc.property(sectionField, ([section, field]) => {
        const value = (
          defaultWidgetTheme[section as keyof WidgetTheme] as Json
        )[field];
        const patch = { [section]: { [field]: value } };
        expect(partialWidgetThemeSchema.parse(patch)).toEqual(patch);
      }),
      { numRuns: 60 },
    );
  });

  it("[proved: exhaustive] every single field of the default theme, sent alone, parses to itself (no default is added anywhere in the schema)", () => {
    for (const [section, value] of Object.entries(defaultWidgetTheme)) {
      if (Array.isArray(value)) continue;
      for (const [field, fieldValue] of Object.entries(value as Json)) {
        const patch = { [section]: { [field]: fieldValue } };
        expect(partialWidgetThemeSchema.parse(patch)).toEqual(patch);
      }
      expect(partialWidgetThemeSchema.parse({ [section]: {} })).toEqual({
        [section]: {},
      });
    }
  });

  it("[fix d691dec] array elements are validated whole: a starter missing its message is refused in a PATCH", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom({}, { message: "" }, { text: "hi" }), {
          minLength: 1,
          maxLength: 4,
        }),
        (starters) => {
          expect(partialWidgetThemeSchema.safeParse({ starters }).success).toBe(
            false,
          );
        },
      ),
      { numRuns: 50 },
    );
  });

  it("[invariant] the PATCH schema is no laxer than the full schema: a field value the full schema refuses is refused in a PATCH", () => {
    const bad = fc.constantFrom<[string, string, unknown]>(
      ["icon", "size", 39],
      ["icon", "size", 81],
      ["icon", "position", "top"],
      ["header", "borderRadius", 51],
      ["header", "showLogo", "yes"],
      ["userMessage", "backgroundColor", ""],
      ["botMessage", "textColor", "x".repeat(51)],
      ["bubble", "delayMs", 30001],
      ["bubble", "delayMs", 1.5],
      ["typography", "baseFontSize", 9],
      ["animations", "transitionDuration", 1001],
      ["timestamps", "format", "iso"],
      ["branding", "linkUrl", "http://example.com"],
      ["handover", "buttonLabel", ""],
      ["handover", "requestedLabel", "x".repeat(161)],
      ["consent", "mode", "silent"],
      ["consent", "linkText", "   "],
      ["consent", "privacyPolicyUrl", "http://example.com"],
    );
    fc.assert(
      fc.property(bad, ([section, field, value]) => {
        const full = {
          ...defaultWidgetTheme,
          [section]: {
            ...(defaultWidgetTheme[section as keyof WidgetTheme] as Json),
            [field]: value,
          },
        };
        expect(widgetThemeSchema.safeParse(full).success).toBe(false);
        expect(
          partialWidgetThemeSchema.safeParse({ [section]: { [field]: value } })
            .success,
        ).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("[invariant] a PATCH taken from a valid theme, merged over a valid theme, is a valid theme", () => {
    fc.assert(
      fc.property(themeAndPatch, ({ stored, patch }) => {
        const parsed = partialWidgetThemeSchema.parse(patch) as Json;
        const merged: Json = { ...stored };
        for (const [section, value] of Object.entries(parsed)) {
          merged[section] = Array.isArray(value)
            ? value
            : {
                ...(stored[section as keyof WidgetTheme] as Json),
                ...(value as Json),
              };
        }
        expect(widgetThemeSchema.safeParse(merged).success).toBe(true);
      }),
      RUNS,
    );
  });
});

describe("patchOf / deepPatchOf (ADR-0015)", () => {
  /** Field schemas wrapped the ways a default can hide. */
  const defaulted = fc.constantFrom<[string, z.ZodType]>(
    ["default", z.number().default(7)],
    ["prefault", z.number().prefault(7)],
    ["nullable(default)", z.number().default(7).nullable()],
    ["default(nullable)", z.number().nullable().default(7)],
    ["default(default)", z.number().default(7).default(9)],
    [
      "nullable(nullable(default))",
      z.number().default(7).nullable().nullable(),
    ],
  );

  it("[fix 186d666] patchOf: an omitted field stays omitted for every way of wrapping a default", () => {
    fc.assert(
      fc.property(defaulted, ([, field]) => {
        const base = z.object({ a: field, b: z.string() });
        // The plain schema does apply the default: the bug's precondition.
        expect(base.parse({ b: "x" })).toHaveProperty("a");
        expect(patchOf(base).parse({})).toEqual({});
        expect(patchOf(base).parse({ b: "x" })).toEqual({ b: "x" });
        expect(patchOf(base).parse({ a: 3 })).toEqual({ a: 3 });
      }),
      { numRuns: 40 },
    );
  });

  it("[fix 575cd4b] patchOf: a default under .nullable() is removed too, and null is still accepted there", () => {
    const base = z.object({ a: z.number().default(7).nullable() });
    expect(patchOf(base).parse({})).toEqual({});
    expect(patchOf(base).parse({ a: null })).toEqual({ a: null });
    expect(patchOf(base).safeParse({ a: "no" }).success).toBe(false);
  });

  it("[fix d691dec] deepPatchOf: a defaulted section sent in part keeps only what was sent, at any nesting depth", () => {
    fc.assert(
      fc.property(
        defaulted,
        fc.integer({ min: 1, max: 4 }),
        ([, field], depth) => {
          let schema: z.ZodObject = z.object({ a: field, b: z.string() });
          let body: Json = { b: "x" };
          for (let i = 0; i < depth; i++) {
            schema = z.object({
              inner: i % 2 === 0 ? schema.prefault({ b: "d" }) : schema,
              tag: z.string().default("t"),
            });
            body = { inner: body };
          }
          const patch = deepPatchOf(schema);
          expect(patch.parse({})).toEqual({});
          expect(patch.parse(body)).toEqual(body);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] agent AI config PATCH: parse returns exactly the keys sent, so a merge can never reset an unsent setting", () => {
    const fullConfig = agentAiConfigSchema.parse({});
    const keys = Object.keys(fullConfig);
    fc.assert(
      fc.property(fc.subarray(keys), (sent) => {
        const body = Object.fromEntries(
          sent.map((k) => [k, (fullConfig as Json)[k]]),
        );
        expect(agentAiConfigUpdateSchema.parse(body)).toEqual(body);
      }),
      RUNS,
    );
    // .strict() survives patchOf: an unknown key is still refused.
    expect(agentAiConfigUpdateSchema.safeParse({ nope: 1 }).success).toBe(
      false,
    );
  });

  it("[proved: exhaustive] agent AI config PATCH: for each of its fields, sending that field alone returns that field alone", () => {
    const fullConfig = agentAiConfigSchema.parse({}) as Json;
    const shape = Object.keys(agentAiConfigSchema.shape);
    expect(agentAiConfigUpdateSchema.parse({})).toEqual({});
    for (const key of shape) {
      if (!(key in fullConfig)) continue;
      const body = { [key]: fullConfig[key] };
      expect(agentAiConfigUpdateSchema.parse(body)).toEqual(body);
    }
  });
});
