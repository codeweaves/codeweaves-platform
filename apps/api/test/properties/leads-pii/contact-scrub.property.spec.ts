import fc from "fast-check";

import {
  findLeadPageUrl,
  personName,
  withoutContactDetails,
} from "@/services/data-extraction.service";

import {
  RUNS,
  anyText,
  asciiDigitsOf,
  clockTime,
  dateWithYear,
  digits,
  email,
  phone,
  phoneSeparator,
  plainPhrase,
} from "./arbitraries";

/**
 * Properties for the pure lead-extraction helpers:
 *   - withoutContactDetails: scrubs the business's side of the transcript
 *   - personName: the NAME field check
 *   - findLeadPageUrl: which page a lead was given on
 */
describe("withoutContactDetails (properties)", () => {
  it("[fix 092b907] no email address in a business message survives", () => {
    fc.assert(
      fc.property(plainPhrase, email, plainPhrase, (before, address, after) => {
        const out = withoutContactDetails(`${before} ${address} ${after}`);
        expect(out).not.toContain(address);
        expect(out).not.toContain("@");
        expect(out).toBe(`${before} [removed] ${after}`);
      }),
      RUNS,
    );
  });

  it("[fix 092b907] no digit of a phone number in a business message survives, in any script", () => {
    fc.assert(
      fc.property(plainPhrase, phone, plainPhrase, (before, number, after) => {
        const out = withoutContactDetails(`${before} ${number} ${after}`);
        expect(asciiDigitsOf(out)).toBe("");
        expect(out).toContain("[removed]");
      }),
      RUNS,
    );
  });

  it("[fix d043c53] one group joined to the next by any phone separator is still one number", () => {
    // Two groups of four or more digits cannot be read as a date (the year
    // would need two short groups before it) or a time (needs a 1-2 digit
    // hour), so every separator must join them into a single removed number.
    fc.assert(
      fc.property(
        digits(4, 6),
        phoneSeparator,
        digits(4, 6),
        (first, separator, second) => {
          const out = withoutContactDetails(
            `call ${first}${separator}${second} now`,
          );
          expect(asciiDigitsOf(out)).toBe("");
        },
      ),
      RUNS,
    );
  });

  it("[fix d043c53] a date with a four-digit year or a clock time is kept exactly as written", () => {
    fc.assert(
      fc.property(
        plainPhrase,
        fc.oneof(dateWithYear, clockTime),
        plainPhrase,
        (before, when, after) => {
          const message = `${before} ${when} ${after}`;
          expect(withoutContactDetails(message)).toBe(message);
        },
      ),
      RUNS,
    );
  });

  it("[fix d043c53] a date range and opening hours keep both ends", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.tuple(dateWithYear, dateWithYear),
          fc.tuple(clockTime, clockTime),
        ),
        fc.constantFrom(" - ", " to ", " – "),
        ([from, to], joiner) => {
          const message = `Open ${from}${joiner}${to} daily`;
          expect(withoutContactDetails(message)).toBe(message);
        },
      ),
      RUNS,
    );
  });

  it("[fix d043c53] a phone number after a kept date is still removed", () => {
    fc.assert(
      fc.property(dateWithYear, phone, (date, number) => {
        expect(withoutContactDetails(`On ${date} call ${number}.`)).toBe(
          `On ${date} call [removed].`,
        );
      }),
      RUNS,
    );
  });

  it("[fix d043c53] a sentence end or a line break never joins two short numbers into a phone", () => {
    fc.assert(
      fc.property(
        digits(1, 6),
        fc.constantFrom(". ", ".\n", "\n", "\n\n"),
        digits(1, 6),
        (first, sentenceBreak, second) => {
          const message = `Founded in ${first}${sentenceBreak}${second} clients`;
          expect(withoutContactDetails(message)).toBe(message);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] text with no digit and no @ is returned unchanged", () => {
    fc.assert(
      fc.property(
        anyText.filter((t) => !/[\p{Nd}@]/u.test(t)),
        (text) => {
          expect(withoutContactDetails(text)).toBe(text);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] never throws and returns a string for arbitrary unicode", () => {
    fc.assert(
      fc.property(anyText, (text) => {
        expect(typeof withoutContactDetails(text)).toBe("string");
      }),
      RUNS,
    );
  });

  it("[invariant] scrubbing is idempotent on messages built from words, emails, phones, dates and times", () => {
    const part = fc.oneof(plainPhrase, email, phone, dateWithYear, clockTime);
    fc.assert(
      fc.property(
        fc.array(part, { minLength: 1, maxLength: 6 }),
        fc.constantFrom(" ", ", ", "\n"),
        (parts, joiner) => {
          const once = withoutContactDetails(parts.join(joiner));
          expect(withoutContactDetails(once)).toBe(once);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] short numbers (fewer than 7 digits) between words are kept: prices, years, pin codes", () => {
    fc.assert(
      fc.property(
        plainPhrase,
        digits(1, 6),
        plainPhrase,
        (before, n, after) => {
          const message = `${before} ${n} ${after}`;
          expect(withoutContactDetails(message)).toBe(message);
        },
      ),
      RUNS,
    );
  });

  // COUNTEREXAMPLES — real inputs where "a contact detail can only come from
  // the visitor's own message" (the doc comment on withoutContactDetails) does
  // not hold. The date/time shield (DATE_OR_TIME) runs before the phone pass
  // and takes a group out of the number, leaving fewer than 7 digits behind.

  it.failing(
    "[counterexample] a phone whose first groups look like a clock time is not removed",
    () => {
      // Expected: "call [removed] now".
      // Actual:   unchanged. "98.76" is shielded as a time; "+91" (2 digits)
      // and "543210" (6 digits) are each under the 7-digit minimum.
      expect(withoutContactDetails("call +91 98.76 543210 now")).toBe(
        "call [removed] now",
      );
    },
  );

  it.failing(
    "[counterexample] an email address written in Devanagari is not removed",
    () => {
      // Expected: "लिखें [removed] पर".
      // Actual:   unchanged. EMAIL_ADDRESS allows \p{L} and \p{N} but not
      // \p{M}, so the vowel signs and virama inside "संपर्क" and "उदाहरण" break
      // the match (personName in the same file does allow \p{M}).
      expect(withoutContactDetails("लिखें संपर्क@उदाहरण.भारत पर")).toBe(
        "लिखें [removed] पर",
      );
    },
  );

  it.failing(
    "[counterexample] a phone written dd-dd-dddd dddd is kept as a date plus a short number",
    () => {
      // Expected: no digit of the number survives.
      // Actual:   unchanged. "98-76-5432" matches the dd-mm-yyyy shape although
      // 98 is not a day and 76 is not a month; " 1098" is then 4 digits.
      expect(
        asciiDigitsOf(withoutContactDetails("call 98-76-5432 1098 now")),
      ).toBe("");
    },
  );
});

describe("personName (properties)", () => {
  const nameWord = fc.constantFrom(
    "Rahul",
    "Mehta",
    "राहुल",
    "शर्मा",
    "D'Souza",
    "Anne-Marie",
    "A.",
    "José",
    "Nguyễn",
    "നിര്‍മ്മല",
    "O’Brien",
  );
  const realName = fc
    .array(nameWord, { minLength: 1, maxLength: 4 })
    .filter((ws) => !ws[0]!.startsWith("A.") || ws.length > 1);

  it("[invariant] a name of letters is kept, with runs of whitespace tidied to one space", () => {
    fc.assert(
      fc.property(
        realName,
        fc.constantFrom(" ", "  ", "\t", " \n "),
        fc.constantFrom("", " ", "   "),
        (words, gap, pad) => {
          const typed = `${pad}${words.join(gap)}${pad}`;
          expect(personName(typed)).toBe(words.join(" "));
        },
      ),
      RUNS,
    );
  });

  it("[invariant] the result is null or a 2-80 character name with no digit, markup or stray whitespace", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText,
          realName.map((w) => w.join(" ")),
        ),
        (v) => {
          const name = personName(v);
          if (name === null) return;
          expect(name.length).toBeGreaterThanOrEqual(2);
          expect(name.length).toBeLessThanOrEqual(80);
          expect(name).not.toMatch(/[\p{Nd}<>&%@:/\\="`;(){}[\]]/u);
          expect(name).toBe(name.trim());
          expect(name).not.toMatch(/\s{2,}|[\t\n\r]/);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] accepting a name is idempotent", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText,
          realName.map((w) => w.join("  ")),
        ),
        (v) => {
          const name = personName(v);
          if (name !== null) expect(personName(name)).toBe(name);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] anything containing a digit or an HTML/URL character is rejected", () => {
    fc.assert(
      fc.property(
        realName.map((w) => w.join(" ")),
        fc.constantFrom(...'0123456789०९<>&%@:/="`;()'.split("")),
        fc.nat(),
        (name, bad, at) => {
          const i = at % (name.length + 1);
          expect(personName(name.slice(0, i) + bad + name.slice(i))).toBeNull();
        },
      ),
      RUNS,
    );
  });
});

describe("findLeadPageUrl (properties)", () => {
  const role = fc.constantFrom("USER", "ASSISTANT", "HUMAN_AGENT", "SYSTEM");
  const page = fc.option(
    fc
      .constantFrom("pricing", "contact", "home", "book")
      .map((p) => `https://site.example/${p}`),
    { nil: null },
  );
  const message = fc.record({ role, content: plainPhrase, pageUrl: page });
  const messages = fc.array(message, { maxLength: 8 });
  const values = fc.dictionary(
    fc.constantFrom("name", "phone", "email", "age", "opted"),
    fc.oneof(plainPhrase, digits(5, 10), fc.integer(), fc.boolean()),
    { maxKeys: 3 },
  );

  it("[invariant] the page returned is always the page of one of the visitor's own messages", () => {
    fc.assert(
      fc.property(messages, values, (msgs, vals) => {
        const found = findLeadPageUrl(msgs, vals);
        const visitorPages = msgs
          .filter((m) => m.role === "USER" && m.pageUrl)
          .map((m) => m.pageUrl);
        if (visitorPages.length === 0) {
          expect(found).toBeNull();
          return;
        }
        expect(found).not.toBeNull();
        expect(visitorPages).toContain(found!.pageUrl);
        if (!found!.matched) {
          expect(found!.pageUrl).toBe(visitorPages[visitorPages.length - 1]);
        }
      }),
      RUNS,
    );
  });

  it("[invariant] a page from the business's side (bot, teammate, event line) is never returned", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            role: fc.constantFrom("ASSISTANT", "HUMAN_AGENT", "SYSTEM"),
            content: plainPhrase,
            pageUrl: fc.constant("https://site.example/business"),
          }),
          { maxLength: 6 },
        ),
        plainPhrase,
        (msgs, value) => {
          expect(findLeadPageUrl(msgs, { v: value })).toBeNull();
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a number is found however the visitor split it: only the digits are compared", () => {
    fc.assert(
      fc.property(
        digits(5, 12),
        fc.array(fc.constantFrom("", " ", "-", ".", " (", ") "), {
          minLength: 12,
          maxLength: 12,
        }),
        messages,
        (number, seps, earlier) => {
          const typed = number
            .split("")
            .map((d, i) => (i === 0 ? d : `${seps[i]!}${d}`))
            .join("");
          const withoutPages = earlier.map((m) => ({ ...m, pageUrl: null }));
          const found = findLeadPageUrl(
            [
              ...withoutPages,
              {
                role: "USER",
                content: `my number is ${typed} thanks`,
                pageUrl: "https://site.example/given-here",
              },
              {
                role: "USER",
                content: "bye",
                pageUrl: "https://site.example/later",
              },
            ],
            { phone: number },
          );
          expect(found).toEqual({
            pageUrl: "https://site.example/given-here",
            matched: true,
          });
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a text value matches as a whole word only, in any letter case", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("Ann", "Rahul", "राहुल", "Mehta"),
        fc.constantFrom("lower", "upper", "same"),
        (name, casing) => {
          const typed =
            casing === "lower"
              ? name.toLowerCase()
              : casing === "upper"
                ? name.toUpperCase()
                : name;
          const hit = findLeadPageUrl(
            [
              {
                role: "USER",
                content: `I am ${typed}.`,
                pageUrl: "https://site.example/a",
              },
            ],
            { name },
          );
          expect(hit?.matched).toBe(true);

          const inside = findLeadPageUrl(
            [
              {
                role: "USER",
                content: `xx${typed}yy`,
                pageUrl: "https://site.example/a",
              },
            ],
            { name },
          );
          expect(inside?.matched).toBe(false);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a value with regex metacharacters never throws and matches itself literally", () => {
    fc.assert(
      fc.property(
        fc
          .array(fc.constantFrom(..."ab.*+?^${}()|[]\\ ".split("")), {
            minLength: 3,
            maxLength: 10,
          })
          .map((cs) => cs.join(""))
          .filter((v) => v.trim().length >= 3 && !/\s{2,}/.test(v.trim())),
        (value) => {
          const found = findLeadPageUrl(
            [
              {
                role: "USER",
                content: `- ${value.trim()} -`,
                pageUrl: "https://site.example/a",
              },
            ],
            { v: value },
          );
          expect(found).toEqual({
            pageUrl: "https://site.example/a",
            matched: true,
          });
        },
      ),
      RUNS,
    );
  });
});
