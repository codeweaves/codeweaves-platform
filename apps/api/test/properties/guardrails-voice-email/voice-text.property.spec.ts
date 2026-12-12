/**
 * Property tests for the voice text pipeline: SentenceBuffer (what is sent to
 * TTS and when), DisplayTextTracker (what the transcript shows) and
 * toSpeakableText (what the engine is asked to pronounce). Title prefixes are
 * explained in injection-detector.property.spec.ts.
 */
import fc from "fast-check";

import {
  hasSpeakableContent,
  markdownToPlainText,
  stripUrlsForSpeech,
  toSpeakableText,
} from "@/common/text/speakable-text";
import { DisplayTextTracker } from "@/modules/voice/utils/display-text";
import { SentenceBuffer } from "@/modules/voice/utils/sentence-buffer";

import { RUNS, chunked, cutsArb, unicodeText } from "./support";

// --- Generators --------------------------------------------------------------

const EN_WORD = fc.constantFrom(
  "the",
  "portfolio",
  "returns",
  "are",
  "strong",
  "today",
  "we",
  "offer",
  "three",
  "plans",
  "price",
  "is",
  "5.5",
  "1,200",
  "Dr.",
  "Mr.",
  "etc.",
  "e.g.",
  "U.S.",
  "p.m.",
  "wait...",
  "www.example.com.",
  "https://example.com/a.b?c=1.",
  "😀",
  "👨\u200D👩\u200D👧",
  "3.",
);
const HI_WORD = fc.constantFrom(
  "नमस्ते",
  "आपका",
  "स्वागत",
  "है",
  "हम",
  "तीन",
  "योजनाएँ",
  "देते",
  "हैं",
  "कृपया",
  "बताइए",
  "धन्यवाद",
);
const TERMINATOR = fc.constantFrom(".", "!", "?", "।", "॥", "?!", "...");
const SPACE = fc.constantFrom(" ", " ", "\n", "\n\n", "  ", "\t", "\r\n");

/** A reply: sentences in English and Hindi, lists, URLs, abbreviations. */
const replyText = (maxSentences = 8): fc.Arbitrary<string> =>
  fc
    .array(
      fc.tuple(
        fc.constantFrom("", "- ", "1. ", "## ", "  "),
        fc.array(fc.oneof(EN_WORD, HI_WORD), { minLength: 1, maxLength: 9 }),
        TERMINATOR,
        SPACE,
      ),
      { maxLength: maxSentences },
    )
    .map((sentences) =>
      sentences
        .map(([lead, words, end, gap]) => lead + words.join(" ") + end + gap)
        .join(""),
    );

/** Collect everything a buffer emits for `parts`, then flush. */
function drain(parts: readonly string[]): {
  streamed: string[];
  last: string | null;
  all: string[];
} {
  const buffer = new SentenceBuffer();
  const streamed = parts.flatMap((p) => buffer.addToken(p));
  const last = buffer.flush();
  return {
    streamed,
    last,
    all: last === null ? streamed : [...streamed, last],
  };
}

const noSpace = (s: string): string => s.replace(/\s+/g, "");
const words = (s: string): string[] => s.split(/\s+/).filter(Boolean);

// --- SentenceBuffer ----------------------------------------------------------

describe("SentenceBuffer properties", () => {
  it("[fix 4672223] a Hindi reply is spoken sentence by sentence: every danda-ended sentence is emitted before the stream ends", () => {
    const sentence = fc
      // Four words or more: always past the 10-character minimum sentence.
      .array(HI_WORD, { minLength: 4, maxLength: 8 })
      .map((w) => w.join(" "));
    fc.assert(
      fc.property(
        fc.array(fc.tuple(sentence, fc.constantFrom("।", "॥")), {
          minLength: 2,
          maxLength: 6,
        }),
        cutsArb,
        (parts, cuts) => {
          const text = parts.map(([s, end]) => s + end).join(" ");
          const { streamed, last } = drain(chunked(text, cuts));
          // All but the last sentence are out before flush().
          expect(streamed).toEqual(
            parts.slice(0, -1).map(([s, end]) => s + end),
          );
          expect(last).toBe(parts.at(-1)![0] + parts.at(-1)![1]);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] nothing is lost, duplicated or reordered: the sentences joined are the reply, for any text and any chunking", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          replyText(30),
          unicodeText(1500),
          fc.constant(" ".repeat(900) + "x"),
        ),
        cutsArb,
        (text, cuts) => {
          const { all } = drain(chunked(text, cuts));
          expect(noSpace(all.join(""))).toBe(noSpace(text));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] the sentences do not depend on how the stream was chunked (replies under the 500-character force-flush)", () => {
    fc.assert(
      fc.property(replyText(), cutsArb, cutsArb, (text, cutsA, cutsB) => {
        fc.pre(text.length < 500);
        const a = drain(chunked(text, cutsA));
        const b = drain(chunked(text, cutsB));
        const oneByOne = drain([...text]);
        expect(a.all).toEqual(b.all);
        expect(a.all).toEqual(oneByOne.all);
        // Words are never cut: only whitespace separates one sentence from the next.
        expect(words(a.all.join(" "))).toEqual(words(text));
      }),
      { numRuns: RUNS },
    );
  });

  it("[invariant] every emitted sentence is non-empty, trimmed and at most 500 characters; flush drains the buffer", () => {
    fc.assert(
      fc.property(
        fc.oneof(replyText(30), unicodeText(1500)),
        cutsArb,
        (text, cuts) => {
          const buffer = new SentenceBuffer();
          const streamed = chunked(text, cuts).flatMap((p) =>
            buffer.addToken(p),
          );
          for (const s of streamed) {
            expect(s.length).toBeGreaterThan(0);
            expect(s).toBe(s.trim());
            expect(s.length).toBeLessThanOrEqual(500);
          }
          const last = buffer.flush();
          if (last !== null) {
            expect(last.length).toBeGreaterThan(0);
            expect(last).toBe(last.trim());
          }
          expect(buffer.flush()).toBeNull();
          expect(buffer.addToken("")).toEqual([]);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] with ordinary small tokens nothing waits longer than 500 characters for its audio", () => {
    fc.assert(
      fc.property(
        fc.oneof(replyText(30), unicodeText(1500)),
        fc.array(fc.integer({ min: 1, max: 40 }), {
          minLength: 1,
          maxLength: 50,
        }),
        (text, sizes) => {
          const buffer = new SentenceBuffer();
          let at = 0;
          for (let i = 0; at < text.length; i++) {
            const size = sizes[i % sizes.length]!;
            buffer.addToken(text.slice(at, at + size));
            at += size;
          }
          expect((buffer.flush() ?? "").length).toBeLessThan(500);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] a forced flush never cuts an emoji in half", () => {
    const loneSurrogate =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const piece = fc.constantFrom("😀", "👍🏽", "a", "शब्द", "x ", "🇮🇳");
    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 200, maxLength: 700 }),
        fc.integer({ min: 1, max: 9 }),
        (pieces, tokenSize) => {
          const tokens: string[] = [];
          for (let i = 0; i < pieces.length; i += tokenSize) {
            tokens.push(pieces.slice(i, i + tokenSize).join(""));
          }
          for (const s of drain(tokens).all) {
            expect(s).not.toMatch(loneSurrogate);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("[invariant] a title such as 'Dr.' or 'e.g.' never ends a streamed sentence", () => {
    const abbreviation = fc.constantFrom(
      "Dr.",
      "Mr.",
      "Mrs.",
      "Prof.",
      "vs.",
      "approx.",
      "e.g.",
      "i.e.",
      "U.S.",
      "p.m.",
      "DR.",
      "E.G.",
    );
    const plain = fc.constantFrom(
      "please",
      "meet",
      "Sharma",
      "today",
      "at",
      "noon",
      "ok",
    );
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            plain,
            plain,
            abbreviation,
            fc.constantFrom("Fine.", "Good!"),
          ),
          {
            minLength: 3,
            maxLength: 25,
          },
        ),
        cutsArb,
        (tokens, cuts) => {
          const text = tokens.join(" ") + " ";
          const { streamed } = drain(chunked(text, cuts));
          for (const s of streamed) {
            expect(s).not.toMatch(
              /(?:^|\s)(?:dr|mr|mrs|prof|vs|approx|e\.g|i\.e|u\.s|p\.m)\.$/i,
            );
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});

// --- DisplayTextTracker ------------------------------------------------------

describe("DisplayTextTracker properties", () => {
  it("[fix 55263a5] the streamed transcript is the reply byte for byte, whatever the chunking", () => {
    fc.assert(
      fc.property(
        fc.oneof(replyText(30), unicodeText(1200)),
        cutsArb,
        (text, cuts) => {
          let raw = "";
          const buffer = new SentenceBuffer();
          const tracker = new DisplayTextTracker(() => raw);
          let transcript = "";
          for (const token of chunked(text, cuts)) {
            raw += token;
            for (const sentence of buffer.addToken(token)) {
              transcript += tracker.next(sentence);
            }
          }
          const rest = buffer.flush();
          if (rest !== null) transcript += tracker.next(rest);
          // Only whitespace after the last sentence is not shown.
          expect(transcript).toBe(text.trimEnd());
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix 55263a5] list items keep their line breaks in the streamed transcript", () => {
    const item = fc
      .array(
        fc.constantFrom(
          "MNC",
          "PMS",
          "focuses",
          "on",
          "large",
          "caps",
          "multi-cap",
        ),
        {
          minLength: 2,
          maxLength: 6,
        },
      )
      .map((w) => `- ${w.join(" ")}.`);
    fc.assert(
      fc.property(
        fc.array(item, { minLength: 2, maxLength: 6 }),
        cutsArb,
        (items, cuts) => {
          const text = items.join("\n");
          let raw = "";
          const buffer = new SentenceBuffer();
          const tracker = new DisplayTextTracker(() => raw);
          const shown: string[] = [];
          for (const token of chunked(text, cuts)) {
            raw += token;
            for (const s of buffer.addToken(token)) shown.push(tracker.next(s));
          }
          const rest = buffer.flush();
          if (rest !== null) shown.push(tracker.next(rest));
          // What the client does: append verbatim. One Markdown item per line.
          expect(shown.join("").split("\n")).toEqual(items);
        },
      ),
      { numRuns: RUNS },
    );
  });
});

// --- toSpeakableText ---------------------------------------------------------

describe("toSpeakableText properties", () => {
  const letters = fc.constantFrom(
    "Great",
    "choice",
    "नमस्ते",
    "your",
    "plan",
    "is",
    "ready",
  );
  const emoji = fc.constantFrom(
    "🔧",
    "🤖",
    "😀",
    "👍🏽",
    "👨\u200D👩\u200D👧\u200D👦",
    "🇮🇳",
    "❤\uFE0F",
    "✅",
    "©",
    "™",
    "1\uFE0F\u20E3",
    "#\uFE0F\u20E3",
    "*\uFE0F\u20E3",
    "9\u20E3",
    "🏳\uFE0F\u200D🌈",
  );
  const keycap = fc
    .tuple(
      fc.constantFrom(..."0123456789#*"),
      fc.constantFrom("\uFE0F\u20E3", "\u20E3"),
    )
    .map(([base, mark]) => base + mark);
  const url = fc
    .tuple(
      fc.constantFrom(
        "https://",
        "http://",
        "www.",
        "HTTPS://",
        "https://www.",
      ),
      fc.constantFrom("example.com", "anandrathipms.com", "x.in", "a-b.co.uk"),
      fc.constantFrom(
        "",
        "/",
        "/path/to/page.php",
        "/a?b=1&c=2",
        "/x#frag",
        "/a_b/c~d",
      ),
    )
    .map(([scheme, host, path]) => scheme + host + path);
  // Written as alternatives, not one character class: joiners and
  // modifiers inside a class are what the linter (rightly) warns about.
  const EMOJI_LEFT =
    /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|[\uFE00-\uFE0F]|\u200D|\u20E3/u;

  it("[fix 91d0128] no emoji, flag, skin tone or joiner reaches the engine, and an emoji-only chunk has nothing to speak", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(letters, emoji, fc.constantFrom(" ", "\n", "! ")), {
          maxLength: 14,
        }),
        fc.array(fc.oneof(emoji, fc.constantFrom(" ", "\n")), {
          minLength: 1,
          maxLength: 8,
        }),
        (mixed, onlyEmoji) => {
          const spoken = toSpeakableText(mixed.join(""));
          expect(spoken).not.toMatch(EMOJI_LEFT);
          // Sarvam rejects text with no language characters.
          expect(hasSpeakableContent(toSpeakableText(onlyEmoji.join("")))).toBe(
            false,
          );
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix 91d0128] stripping emoji keeps every word that was written", () => {
    fc.assert(
      fc.property(
        fc.array(letters, { minLength: 1, maxLength: 8 }),
        fc.array(fc.tuple(fc.nat({ max: 8 }), emoji), { maxLength: 6 }),
        (wordsIn, inserts) => {
          const parts: string[] = [...wordsIn];
          for (const [at, e] of inserts) {
            const i = at % parts.length;
            parts[i] = parts[i] + e;
          }
          expect(toSpeakableText(parts.join(" "))).toBe(wordsIn.join(" "));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix 1ae1c69] a keycap emoji is removed whole: its digit, # or * is not left behind to be read out", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(letters, fc.option(keycap, { nil: "" })), {
          minLength: 1,
          maxLength: 8,
        }),
        (pairs) => {
          const text = pairs.map(([w, k]) => `${w} ${k}`).join(" ");
          const spoken = toSpeakableText(text);
          expect(spoken).not.toMatch(/[0-9#*]/);
          expect(spoken).toBe(pairs.map(([w]) => w).join(" "));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix 55263a5] no URL is read aloud; a Markdown link is spoken as its label", () => {
    const label = fc
      .array(fc.constantFrom("MNC", "PMS", "our", "site", "योजना"), {
        minLength: 1,
        maxLength: 3,
      })
      .map((w) => w.join(" "));
    const piece = fc.oneof(
      letters.map((w) => ({ text: w, spoken: [w] })),
      url.map((u) => ({ text: u, spoken: [] as string[] })),
      url.map((u) => ({ text: `(${u})`, spoken: [] as string[] })),
      url.map((u) => ({ text: `<${u}>`, spoken: [] as string[] })),
      fc
        .tuple(label, url)
        .map(([l, u]) => ({ text: `[${l}](${u})`, spoken: l.split(" ") })),
      fc
        .tuple(label, url)
        .map(([l, u]) => ({ text: `**[${l}](${u})**`, spoken: l.split(" ") })),
    );
    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 1, maxLength: 10 }),
        (pieces) => {
          const spoken = toSpeakableText(pieces.map((p) => p.text).join(" "));
          expect(spoken).not.toMatch(/https?:|www\.|\.com|\.php|\/\//i);
          expect(spoken).not.toMatch(/\(\s*\)|\[\s*\]|<\s*>/);
          expect(spoken.split(" ").filter(Boolean)).toEqual(
            pieces.flatMap((p) => p.spoken),
          );
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix a9b84af] a chunk that is only links, emoji and punctuation has nothing to speak", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            url,
            emoji,
            fc.constantFrom(" ", "\n", "- ", "(", ")", "**", ":", ".", "> "),
          ),
          { minLength: 1, maxLength: 10 },
        ),
        (parts) => {
          // Pieces are space-separated so a URL never swallows the next piece.
          const text = parts.join(" ");
          expect(hasSpeakableContent(toSpeakableText(text))).toBe(false);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix 55263a5] a bulleted list is spoken with a pause after each item, never '..' or ':.'", () => {
    const item = fc
      .array(letters, { minLength: 1, maxLength: 4 })
      .map((w) => w.join(" "));
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.constantFrom("- ", "* ", "+ ", "  - "),
            item,
            fc.constantFrom("", ".", ":", "!", ","),
          ),
          {
            minLength: 2,
            maxLength: 6,
          },
        ),
        (items) => {
          const spoken = toSpeakableText(
            items.map(([b, t, end]) => b + t + end).join("\n"),
          );
          const expected = items
            .map(
              ([, t, end], i) =>
                t + (end === "" && i < items.length - 1 ? "." : end),
            )
            .join(" ");
          expect(spoken).toBe(expected);
          expect(spoken).not.toMatch(/\.\.|[:;,]\./);
        },
      ),
      { numRuns: RUNS },
    );
  });

  const markdownish = fc
    .array(
      fc.oneof(
        letters,
        emoji,
        url,
        fc.constantFrom(
          " ",
          "\n",
          "\n\n",
          "- ",
          "* ",
          "# ",
          "> ",
          "**",
          "__",
          "~~",
          "_",
          "`",
          "```",
          "|",
          "(",
          ")",
          "[",
          "]",
          "<",
          ">",
          ".",
          ":",
          ",",
          "!",
          "[label](https://b.co)",
          "![alt](https://b.co/i.png)",
        ),
        unicodeText(6),
      ),
      { maxLength: 16 },
    )
    .map((a) => a.join(""));

  it("[invariant] the spoken text is one tidy line: no Markdown markers, no emoji, single spaces, trimmed", () => {
    fc.assert(
      fc.property(markdownish, (text) => {
        const spoken = toSpeakableText(text);
        expect(spoken).toBe(spoken.trim());
        expect(spoken).not.toMatch(/\s{2,}|[\n\r\t]/);
        expect(spoken).not.toMatch(/[*_~`|]/);
        expect(spoken).not.toMatch(EMOJI_LEFT);
        // A space is never left in front of closing punctuation.
        expect(spoken).not.toMatch(/\s[.,!?;:]/);
      }),
      { numRuns: RUNS * 2 },
    );
  });

  it("[invariant] plain prose is spoken exactly as written", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.array(letters, { minLength: 1, maxLength: 6 }),
            fc.constantFrom(".", "!", "?", "।"),
          ),
          {
            minLength: 1,
            maxLength: 5,
          },
        ),
        (sentences) => {
          const text = sentences.map(([w, end]) => w.join(" ") + end).join(" ");
          expect(toSpeakableText(text)).toBe(text);
          expect(markdownToPlainText(text)).toBe(text);
          expect(stripUrlsForSpeech(text)).toBe(text);
          expect(hasSpeakableContent(text)).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] idempotent on replies where every line starts with its marker or a word", () => {
    // The docstring promises idempotence for all text; that is false in
    // general (see the counterexample below). It does hold when nothing that
    // gets stripped (emoji, URL) sits in front of a list, heading or quote
    // marker: each line here is "marker? word (word | emoji | link)* end".
    const line = fc
      .tuple(
        fc.constantFrom("", "- ", "* ", "1. ", "## ", "> ", "  - "),
        letters,
        fc.array(
          fc.oneof(
            letters,
            emoji,
            url,
            fc.constantFrom("**bold**", "`code`", "[site](https://b.co)"),
          ),
          {
            maxLength: 6,
          },
        ),
        fc.constantFrom(".", "!", "?", "\u0964", ":", ""),
      )
      .map(
        ([lead, first, rest, end]) => lead + [first, ...rest].join(" ") + end,
      );
    fc.assert(
      fc.property(
        fc.array(line, { minLength: 1, maxLength: 6 }),
        fc.constantFrom("\n", "\n\n"),
        (lines, gap) => {
          const once = toSpeakableText(lines.join(gap));
          expect(toSpeakableText(once)).toBe(once);
        },
      ),
      { numRuns: RUNS },
    );
  });

  // speakable-text.ts: "Idempotent: safe to call on text that has already been
  // through it." Not so when stripping one construct uncovers another at the
  // start of a line. List, heading and quote markers are looked for first;
  // emoji and URLs are removed afterwards, so a marker that follows one of
  // them survives the first pass and is only removed by a second.
  // Effect on the single pass the pipeline makes: the engine is handed the
  // marker ("- Done", "# Plans", "- our site").
  // Same family: "\u{1F4CC} # Plans", "https://example.com - our site",
  // "**> quoted**".
  // Expected: "Done". Actual first pass: "- Done"; second pass: "Done".
  it.failing(
    "[counterexample] an emoji or URL in front of a list, heading or quote marker makes toSpeakableText non-idempotent",
    () => {
      const once = toSpeakableText("\u2705 - Done");
      expect(toSpeakableText(once)).toBe(once);
    },
  );
});
