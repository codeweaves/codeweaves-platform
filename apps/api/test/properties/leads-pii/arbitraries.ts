import fc from "fast-check";

/**
 * Shared generators for the lead / PII property specs. Values are built
 * structurally (a phone is digit groups joined by real separators, a card
 * carries a real Luhn check digit) so the properties exercise the shapes the
 * recognizers were written for, not random noise.
 */

export const RUNS = { numRuns: 200 } as const;

const ASCII_DIGITS = "0123456789";
const DEVANAGARI_DIGITS = "०१२३४५६७८९";

/** One decimal digit, 0-9. */
export const digit = fc.integer({ min: 0, max: 9 });

/** `n` ASCII digits as a string. */
export const digits = (min: number, max = min) =>
  fc.array(digit, { minLength: min, maxLength: max }).map((ds) => ds.join(""));

/** The same number written in Devanagari digits. */
export const toDevanagari = (ascii: string) =>
  ascii.replace(/\d/g, (d) => DEVANAGARI_DIGITS[Number(d)]!);

/** Writes an ASCII digit string in ASCII or Devanagari digits. */
export const inEitherScript = (ascii: fc.Arbitrary<string>) =>
  fc
    .tuple(ascii, fc.boolean())
    .map(([s, deva]) => (deva ? toDevanagari(s) : s));

/** Words with no digit, no "@" and no "[": never a contact detail or a token. */
export const plainWord = fc.constantFrom(
  "call",
  "us",
  "at",
  "our",
  "office",
  "please",
  "write",
  "to",
  "the",
  "team",
  "नमस्ते",
  "कृपया",
  "संपर्क",
  "करें",
  "Grüße",
  "día",
  "ok",
);

/** A short digit-free phrase, e.g. "please call our office". */
export const plainPhrase = fc
  .array(plainWord, { minLength: 1, maxLength: 5 })
  .map((ws) => ws.join(" "));

const emailLocalChar = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCXYZ0123456789._%+-".split(""),
);
const emailLabelChar = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABC0123456789-".split(""),
);
const str = (chars: fc.Arbitrary<string>, min: number, max: number) =>
  fc.array(chars, { minLength: min, maxLength: max }).map((cs) => cs.join(""));

/**
 * An email address: local part, 1-3 domain labels, alphabetic TLD. Latin
 * script only: an address in a script with combining marks is a known
 * counterexample, pinned in contact-scrub.property.spec.ts.
 */
export const email = fc
  .tuple(
    str(emailLocalChar, 1, 12),
    fc.array(str(emailLabelChar, 1, 8), { minLength: 1, maxLength: 3 }),
    fc.constantFrom("com", "in", "co", "org", "io", "museum"),
  )
  .map(([local, labels, tld]) => `${local}@${labels.join(".")}.${tld}`);

/**
 * The joins the phone fix (d043c53) names: spaces, hyphen, the Unicode dashes,
 * slash, brackets, a dot directly before the next digit, and none at all.
 */
export const phoneSeparator = fc.constantFrom(
  "",
  " ",
  "-",
  " - ",
  "‑", // non-breaking hyphen
  " – ", // en dash
  "—", // em dash
  "−", // minus sign
  "/",
  ") ",
  " (",
  ".",
  " ",
);

/** Separators that can never make a digit group look like a date or a time. */
export const phoneSeparatorNoDot = fc.constantFrom(
  "",
  " ",
  " – ",
  "—",
  ") ",
  " ",
);

/**
 * A phone number of 7-15 digits in groups of 3-5, optional "+", in ASCII or
 * Devanagari digits. Groups of 3+ joined without a dot, hyphen or slash cannot
 * be read as a date (dd-mm-yyyy) or a clock time (hh.mm), so the scrubber has
 * no reason to keep any part of it.
 */
export const phone = fc
  .tuple(
    fc.boolean(),
    fc.array(digits(3, 5), { minLength: 2, maxLength: 3 }),
    fc.array(phoneSeparatorNoDot, { minLength: 3, maxLength: 3 }),
    fc.boolean(),
  )
  .filter(([, groups]) => groups.join("").length >= 7)
  .map(([plus, groups, seps, deva]) => {
    const body = groups
      .map((g, i) => (i === 0 ? g : `${seps[i]!}${g}`))
      .join("");
    const written = deva ? toDevanagari(body) : body;
    return `${plus ? "+" : ""}${written}`;
  });

/** Every digit of `s`, in any script, as ASCII. */
export const asciiDigitsOf = (s: string) =>
  (s.match(/\p{Nd}/gu) ?? [])
    .map((d) => {
      const i = DEVANAGARI_DIGITS.indexOf(d);
      return i === -1 ? d : ASCII_DIGITS[i]!;
    })
    .join("");

/** Luhn check digit for a digit-string body. */
export const luhnCheckDigit = (body: string): number => {
  let sum = 0;
  let double = true;
  for (let i = body.length - 1; i >= 0; i--) {
    let n = body.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return (10 - (sum % 10)) % 10;
};

/** A Luhn-valid card number, 13-19 digits, no separators. */
export const cardDigits = digits(12, 18).map(
  (body) => `${body}${luhnCheckDigit(body)}`,
);

/** A card as people type it: bare, or in groups of four by space or dash. */
export const card = fc
  .tuple(cardDigits, fc.constantFrom("", " ", "-"))
  .map(([d, sep]) => (sep ? (d.match(/.{1,4}/g) ?? []).join(sep) : d));

/** A bank account number: 9-18 digits, never starting with 0. */
export const bankAccount = fc
  .tuple(fc.integer({ min: 1, max: 9 }), digits(8, 17))
  .map(([first, rest]) => `${first}${rest}`);

const upper = fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""));

/** A PAN: five letters, four digits, one letter. */
export const pan = fc
  .tuple(str(upper, 5, 5), digits(4), upper)
  .map(([a, n, z]) => `${a}${n}${z}`);

/** An IFSC code: four letters, a zero, six alphanumerics. */
export const ifsc = fc
  .tuple(
    str(upper, 4, 4),
    str(
      fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("")),
      6,
      6,
    ),
  )
  .map(([bank, branch]) => `${bank}0${branch}`);

const two = (n: number) => String(n).padStart(2, "0");

/** A calendar date with a four-digit year, e.g. 12-12-2026 or 2026/12/18. */
export const dateWithYear = fc
  .tuple(
    fc.integer({ min: 1, max: 28 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1950, max: 2035 }),
    fc.constantFrom("-", ".", "/"),
    fc.boolean(),
  )
  .map(([d, m, y, sep, yearFirst]) =>
    yearFirst
      ? `${y}${sep}${two(m)}${sep}${two(d)}`
      : `${two(d)}${sep}${two(m)}${sep}${y}`,
  );

/** A clock time, e.g. 10.30 or 18:00. */
export const clockTime = fc
  .tuple(
    fc.integer({ min: 0, max: 23 }),
    fc.integer({ min: 0, max: 59 }),
    fc.constantFrom(".", ":"),
  )
  .map(([h, m, sep]) => `${h}${sep}${two(m)}`);

/** Arbitrary text including astral characters, zero-width joiners and RTL. */
export const anyText = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 60 }),
  fc.string({ unit: "binary", maxLength: 60 }),
  fc
    .array(
      fc.constantFrom(
        "​",
        "‌",
        "‍",
        "",
        "",
        "[",
        "]",
        "@",
        ".",
        "9",
        "०",
        "a",
        " ",
        "\n",
      ),
      { maxLength: 40 },
    )
    .map((cs) => cs.join("")),
);
