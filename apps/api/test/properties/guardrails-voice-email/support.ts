import fc from "fast-check";

/** Runs per property. Kept low enough that the whole folder stays fast. */
export const RUNS = 200;

/**
 * Cut `text` into consecutive chunks at arbitrary UTF-16 offsets (a stream may
 * split anywhere, including inside a surrogate pair). Joining the chunks gives
 * `text` back.
 */
export function chunked(text: string, cuts: readonly number[]): string[] {
  if (text.length === 0) return [];
  const points = [...new Set(cuts.map((c) => c % (text.length + 1)))]
    .filter((p) => p > 0 && p < text.length)
    .sort((a, b) => a - b);
  const out: string[] = [];
  let from = 0;
  for (const p of points) {
    out.push(text.slice(from, p));
    from = p;
  }
  out.push(text.slice(from));
  return out;
}

/** Cut points for {@link chunked}. */
export const cutsArb = fc.array(fc.nat({ max: 5000 }), { maxLength: 40 });

/** Text made of whole Unicode code points (no lone surrogates). */
export const unicodeText = (maxLength = 200): fc.Arbitrary<string> =>
  fc.string({ unit: "grapheme", maxLength });

/** Any UTF-16 string at all, lone surrogates included. */
export const anyText = (maxLength = 200): fc.Arbitrary<string> =>
  fc.string({ unit: "binary", maxLength });
