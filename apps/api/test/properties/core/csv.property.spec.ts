import fc from "fast-check";
import { CSV_BOM, csvCell, csvFilenameSegment, csvRow } from "@/utils/csv";

const NUM_RUNS = 200;

/**
 * Reference RFC 4180 reader, written from the spec and independent of the
 * serialiser: records end at CRLF outside quotes, a quoted field may hold
 * commas, CR, LF and doubled quotes.
 */
function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let i = 0;
  let quoted = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
      } else if (ch === '"') {
        quoted = false;
        i++;
      } else {
        field += ch;
        i++;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
      i++;
    } else if (ch === ",") {
      record.push(field);
      field = "";
      i++;
    } else if (ch === "\r" && text[i + 1] === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i += 2;
    } else {
      field += ch;
      i++;
    }
  }
  if (field !== "" || record.length > 0) throw new Error("unterminated record");
  return records;
}

/** Text biased towards the characters CSV and spreadsheets care about. */
const cellText = fc.oneof(
  fc.string(),
  fc.string({
    unit: fc.constantFrom(
      ..."=+-@\t\r\n\",' 0123456789aZ;|()".split(""),
      "é",
      "名",
      "😀",
    ),
    maxLength: 12,
  }),
);

const TRIGGERS = ["=", "+", "-", "@", "\t", "\r"];
const isPlainPhone = (s: string) => /^\+[\d ]+$/.test(s) && /\d/.test(s);

describe("csv properties", () => {
  it("[invariant] a row of N values always reads back as exactly one record of N cells (no value can shift a column or split a record)", () => {
    fc.assert(
      fc.property(fc.array(cellText, { minLength: 1, maxLength: 8 }), (row) => {
        const records = parseCsv(csvRow(row));
        expect(records).toHaveLength(1);
        expect(records[0]).toHaveLength(row.length);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] every cell reads back as the value typed, or as that value behind a single leading quote, and nothing else", () => {
    fc.assert(
      fc.property(fc.array(cellText, { minLength: 1, maxLength: 8 }), (row) => {
        const cells = parseCsv(csvRow(row))[0]!;
        row.forEach((value, i) => {
          expect([value, `'${value}`]).toContain(cells[i]);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] several rows written one after another read back as the same number of records", () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(cellText, { minLength: 1, maxLength: 5 }), {
          minLength: 1,
          maxLength: 6,
        }),
        (rows) => {
          const records = parseCsv(rows.map(csvRow).join(""));
          expect(records.map((r) => r.length)).toEqual(
            rows.map((r) => r.length),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] no cell a spreadsheet reads starts with a formula trigger (= + - @ tab CR), unless it is a plain phone number", () => {
    fc.assert(
      fc.property(fc.constantFrom(...TRIGGERS, ""), cellText, (lead, rest) => {
        const value = lead + rest;
        const read = parseCsv(csvRow([value]))[0]![0]!;
        if (TRIGGERS.some((t) => read.startsWith(t))) {
          expect(isPlainPhone(read)).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[invariant] a value that starts with no trigger is never altered", () => {
    fc.assert(
      fc.property(cellText, (value) => {
        fc.pre(!TRIGGERS.some((t) => value.startsWith(t)));
        expect(parseCsv(csvRow([value]))[0]![0]).toBe(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 062e871] a plain phone number (+ then digits and spaces) is exported exactly as typed", () => {
    fc.assert(
      fc.property(
        fc
          .string({
            unit: fc.constantFrom(..."0123456789 ".split("")),
            minLength: 1,
            maxLength: 18,
          })
          .filter((s) => /\d/.test(s)),
        (digits) => {
          const phone = `+${digits}`;
          expect(csvCell(phone)).toBe(phone);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 062e871] a + value holding anything but digits and spaces still gets the quote (the phone exception cannot be used to smuggle a formula)", () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom(..."0123456789 ".split("")),
          maxLength: 8,
        }),
        fc
          .string({ minLength: 1, maxLength: 1 })
          .filter((c) => !/[\d ]/.test(c)),
        fc.string({
          unit: fc.constantFrom(..."0123456789 A(-".split("")),
          maxLength: 8,
        }),
        (before, intruder, after) => {
          const value = `+${before}${intruder}${after}`;
          expect(parseCsv(csvRow([value]))[0]![0]).toBe(`'${value}`);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] null and undefined are empty cells; numbers, booleans and objects never break the row", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.constant(undefined),
            fc.double({ noNaN: false }),
            fc.boolean(),
            fc.dictionary(fc.string({ maxLength: 4 }), cellText, {
              maxKeys: 3,
            }),
            fc.array(cellText, { maxLength: 3 }),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (row) => {
          const cells = parseCsv(csvRow(row))[0]!;
          expect(cells).toHaveLength(row.length);
          row.forEach((value, i) => {
            if (value === null || value === undefined)
              expect(cells[i]).toBe("");
            else if (typeof value === "object")
              expect(cells[i]).toBe(JSON.stringify(value));
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] csvCell output is deterministic and the BOM is the single U+FEFF character", () => {
    expect(CSV_BOM).toBe(String.fromCharCode(0xfeff));
    fc.assert(
      fc.property(cellText, (value) => {
        expect(csvCell(value)).toBe(csvCell(value));
      }),
      { numRuns: 50 },
    );
  });

  it("[invariant] a filename segment is 1 to 60 characters of a-z, 0-9 and hyphen for any label, so it cannot break out of Content-Disposition", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (label) => {
        const segment = csvFilenameSegment(label);
        expect(segment).toMatch(/^[a-z0-9-]{1,60}$/);
        expect(segment.startsWith("-")).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a filename segment is unchanged by a second pass, up to a hyphen left at the 60-character cut", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (label) => {
        const once = csvFilenameSegment(label);
        expect(csvFilenameSegment(once)).toBe(once.replace(/-+$/, ""));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
