/**
 * Shared fast-check generators for the widget theme (Area D property specs).
 * Not a spec: jest only picks up *.spec.ts.
 */
import fc from "fast-check";
import type { WidgetTheme } from "@repo/validation";

const HEX = "0123456789abcdefABCDEF".split("");

export const hexDigits = (n: number): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...HEX), { minLength: n, maxLength: n })
    .map((d) => d.join(""));

/** #rrggbb, the only form the editor's colour picker writes. */
export const hex6 = hexDigits(6).map((h) => `#${h}`);
/** #rgb and #rrggbb, with and without the hash. */
export const parseableHex = fc
  .tuple(fc.constantFrom(3, 6), fc.boolean())
  .chain(([n, hash]) => hexDigits(n).map((h) => (hash ? `#${h}` : h)));
/** #rgba / #rrggbbaa (alpha), which contrast maths does not support. */
export const alphaHex = fc
  .constantFrom(4, 8)
  .chain((n) => hexDigits(n).map((h) => `#${h}`));

const int = (min: number, max: number) => fc.integer({ min, max });
const text = (max: number, min = 0) =>
  fc.string({ minLength: min, maxLength: max });
/** A non-blank label that survives `.trim()` unchanged. */
const label = (max: number) =>
  fc
    .string({ minLength: 1, maxLength: max })
    .map((s) => s.trim())
    .filter((s) => s.length >= 1);
const httpsUrl = fc
  .webUrl({ validSchemes: ["https"] })
  .filter((u) => u.length <= 200);

const messageArb = fc.record({
  backgroundColor: hex6,
  textColor: hex6,
  borderRadius: int(0, 50),
});

const avatarArb = fc.record({
  show: fc.boolean(),
  type: fc.constantFrom(
    "robot",
    "machine",
    "bot",
    "support",
    "custom",
    "user",
  ) as fc.Arbitrary<WidgetTheme["botAvatar"]["type"]>,
  shape: fc.constantFrom("circle", "square", "rounded") as fc.Arbitrary<
    WidgetTheme["botAvatar"]["shape"]
  >,
  backgroundColor: hex6,
  color: hex6,
});

/** A complete theme that `widgetThemeSchema` accepts unchanged. */
export const validTheme: fc.Arbitrary<WidgetTheme> = fc.record({
  icon: fc.record({
    position: fc.constantFrom("left", "right") as fc.Arbitrary<
      "left" | "right"
    >,
    backgroundColor: hex6,
    hoverBackgroundColor: hex6,
    size: int(40, 80),
    borderRadius: int(0, 50),
    shadow: text(200, 1),
  }),
  header: fc.record({
    title: text(40),
    subtitle: text(60),
    backgroundColor: hex6,
    textColor: hex6,
    subtitleColor: hex6,
    showLogo: fc.boolean(),
    borderRadius: int(0, 50),
  }),
  userMessage: messageArb,
  botMessage: messageArb,
  botAvatar: avatarArb,
  userAvatar: avatarArb,
  input: fc.record({
    backgroundColor: hex6,
    textColor: hex6,
    placeholderText: text(40),
    placeholderColor: hex6,
    borderColor: hex6,
    borderRadius: int(0, 50),
  }),
  sendButton: fc.record({
    backgroundColor: hex6,
    hoverBackgroundColor: hex6,
    iconColor: hex6,
    borderRadius: int(0, 50),
  }),
  body: fc.record({ backgroundColor: hex6 }),
  bubble: fc.record({
    enabled: fc.boolean(),
    text: text(120),
    backgroundColor: hex6,
    textColor: hex6,
    delayMs: int(0, 30000),
  }),
  typography: fc.record({ fontFamily: text(40), baseFontSize: int(10, 24) }),
  animations: fc.record({
    transitionDuration: int(0, 1000),
    showTypingIndicator: fc.boolean(),
  }),
  timestamps: fc.record({
    show: fc.boolean(),
    format: fc.constantFrom("12h", "24h") as fc.Arbitrary<"12h" | "24h">,
    color: hex6,
  }),
  starters: fc.array(fc.record({ message: label(80) }), { maxLength: 4 }),
  branding: fc.record({
    enabled: fc.boolean(),
    textPrefix: text(30),
    useLogo: fc.boolean(),
    linkText: text(30),
    linkUrl: httpsUrl,
    textColor: hex6,
    linkColor: hex6,
  }),
  handover: fc.record({
    buttonLabel: text(40, 1),
    buttonBackgroundColor: hex6,
    buttonTextColor: hex6,
    connectedLineColor: hex6,
    requestedLabel: text(160, 1),
    requestedLineColor: hex6,
    endedLabel: text(160, 1),
    endedLineColor: hex6,
  }),
  // Always a notice that may legally be switched on: the link is set.
  consent: fc.record({
    enabled: fc.boolean(),
    mode: fc.constantFrom("notice", "consent") as fc.Arbitrary<
      "notice" | "consent"
    >,
    noticeText: label(500),
    linkText: label(40),
    privacyPolicyUrl: httpsUrl,
    buttonLabel: label(30),
    withdrawLabel: label(40),
    textColor: hex6,
    linkColor: hex6,
  }),
});

type Json = Record<string, unknown>;

/**
 * A PATCH body cut out of a valid theme: a random subset of sections, and in
 * each a random non-empty subset of its fields. `starters` (an array) is kept
 * or dropped whole, as the merge replaces arrays whole (ADR-0016).
 */
export const patchOfTheme = (theme: WidgetTheme): fc.Arbitrary<Json> => {
  const sections = Object.keys(theme) as (keyof WidgetTheme)[];
  return fc
    .tuple(fc.subarray(sections), fc.infiniteStream(fc.boolean()))
    .map(([picked, keepField]) => {
      const patch: Json = {};
      for (const section of picked) {
        const value = theme[section];
        if (Array.isArray(value)) {
          patch[section] = value;
          continue;
        }
        const fields: Json = {};
        for (const [k, v] of Object.entries(value as Json)) {
          if (keepField.next().value) fields[k] = v;
        }
        patch[section] = fields;
      }
      return patch;
    });
};

/** A stored theme and a PATCH body drawn from a second, independent theme. */
export const themeAndPatch = fc
  .tuple(validTheme, validTheme)
  .chain(([stored, other]) =>
    patchOfTheme(other).map((patch) => ({ stored, patch })),
  );
