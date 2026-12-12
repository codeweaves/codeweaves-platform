/**
 * Properties of the widget's markdown renderer
 * (apps/widget/src/utils/simple-markdown.ts). Its output is assigned to
 * innerHTML, so the safety properties are about the exact HTML it can emit.
 */
import fc from "fast-check";
import {
  renderMarkdown,
  stripTrailingIncompleteMarkdown,
} from "../../../../widget/src/utils/simple-markdown";

const RUNS = { numRuns: 200 };

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** The only tags the renderer may emit, attributes included, verbatim. */
const SAFE_TAGS = [
  /<p style="margin:0\.15rem 0;">/g,
  /<\/p>/g,
  /<br\/>/g,
  /<ul style="list-style:disc;padding-left:1\.25rem;margin:0\.25rem 0;">/g,
  /<ol style="list-style:decimal;padding-left:1\.25rem;margin:0\.25rem 0;">/g,
  /<\/ul>/g,
  /<\/ol>/g,
  /<li style="margin:2px 0;">/g,
  /<\/li>/g,
  /<strong style="font-weight:600;">/g,
  /<\/strong>/g,
  /<em>/g,
  /<\/em>/g,
  /<code style="background:#f3f4f6;padding:1px 4px;border-radius:3px;font-size:0\.85em;">/g,
  /<\/code>/g,
  // href: http(s) only, and nothing that could close the attribute or the tag.
  /<a href="https?:\/\/[^"<>]*" target="_blank" rel="noopener noreferrer" style="color:#2563eb;text-decoration:underline;">/g,
  /<\/a>/g,
];

/** What is left of the output once every allowed tag is removed. */
function textAfterRemovingSafeTags(html: string): string {
  return SAFE_TAGS.reduce((rest, tag) => rest.replace(tag, ""), html);
}

const anchors = (html: string): { href: string; label: string }[] =>
  [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((m) => ({
    href: m[1]!,
    label: m[2]!,
  }));

// Markdown with structure: delimiters that nest, cross and stay open; links
// whose URL or label tries to break out of the attribute; raw HTML.
const word = fc.constantFrom(
  "hello",
  "a",
  "price_list",
  "2*3",
  "x",
  "É",
  "नमस्ते",
  "",
);
const hostileUrl = fc.constantFrom(
  "https://example.com",
  "http://example.com/a_b_c",
  'https://example.com/"onmouseover="alert(1)',
  "https://example.com/'onclick='alert(1)",
  "https://example.com/><script>alert(1)</script>",
  "https://example.com/a)b",
  "https://example.com/`code`",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:x",
  "//example.com",
  " https://example.com",
  "https://",
  "https://exa\uE000mple.com",
);
const fragment = fc.oneof(
  word,
  fc.constantFrom(
    "**",
    "*",
    "__",
    "_",
    "`",
    "```",
    "[",
    "]",
    "(",
    ")",
    "](",
    "- ",
    "* ",
    "1. ",
    "\n",
    "\n\n",
    " ",
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '<a href="javascript:alert(1)">x</a>',
    "</p>",
    "&lt;",
    "&quot;",
    '"',
    "'",
    "\uE000",
    "\uE0000\uE000",
    "\uE0001\uE000",
  ),
  hostileUrl,
  fc.tuple(word, hostileUrl).map(([l, u]) => `[${l}](${u})`),
  fc.tuple(word, hostileUrl).map(([l, u]) => `[\`${l}\`](${u})`),
  fc.tuple(hostileUrl, hostileUrl).map(([l, u]) => `[${l}](${u})`),
  word.map((w) => `**${w}**`),
  word.map((w) => `*${w}*`),
  word.map((w) => `_${w}_`),
  word.map((w) => `\`${w}\``),
  fc.string({ maxLength: 8 }),
);
const markdown = fc
  .array(fragment, { maxLength: 14 })
  .map((parts) => parts.join(""));

describe("renderMarkdown: safety of the emitted HTML", () => {
  it("[invariant] the output is built only from the renderer's own fixed tags; every < > from the message is escaped", () => {
    fc.assert(
      fc.property(fc.oneof(markdown, fc.string({ unit: "binary" })), (text) => {
        const rest = textAfterRemovingSafeTags(renderMarkdown(text));
        expect(rest).not.toMatch(/[<>]/);
      }),
      { numRuns: 1000 },
    );
  });

  it("[invariant] every link the renderer emits points at http(s), and no attribute other than its own fixed ones exists", () => {
    fc.assert(
      fc.property(markdown, (text) => {
        const html = renderMarkdown(text);
        for (const { href } of anchors(html)) {
          expect(href).toMatch(/^https?:\/\//);
        }
        // No tag carries an event handler, and no href can be a script URL.
        expect(html).not.toMatch(/<[^>]*\son\w+\s*=/i);
        expect(html).not.toMatch(/href="\s*(javascript|data|vbscript):/i);
        expect(html).not.toMatch(/<script/i);
      }),
      { numRuns: 1000 },
    );
  });

  it("[invariant] a quote from the message never appears raw inside a tag, so it cannot end an attribute", () => {
    fc.assert(
      fc.property(markdown, (text) => {
        const rest = textAfterRemovingSafeTags(renderMarkdown(text));
        expect(rest).not.toContain('"');
      }),
      { numRuns: 500 },
    );
  });

  it("[invariant] the private-use placeholder character never comes from the message, so a message cannot forge a held link or code span", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            word,
            fc.constantFrom("\uE000", "\uE0000\uE000", "\uE0001\uE000", " "),
          ),
          { maxLength: 10 },
        ),
        (parts) => {
          // No code span, link or URL in the message: nothing is ever held.
          const html = renderMarkdown(parts.join(""));
          expect(html).not.toContain("\uE000");
          expect(html).not.toContain("<a ");
          expect(html).not.toContain("<code");
        },
      ),
      RUNS,
    );
  });

  it("[invariant] renderMarkdown is total and deterministic on any string, lone surrogates included", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 200 }), (text) => {
        expect(renderMarkdown(text)).toBe(renderMarkdown(text));
      }),
      RUNS,
    );
  });

  it("[invariant] plain prose survives intact: removing the tags and unescaping gives back each trimmed line", () => {
    const proseLine = fc
      .array(
        fc.constantFrom("Hello", "world", "5 < 6", "a & b", 'say "hi"', "É"),
        { minLength: 1, maxLength: 6 },
      )
      .map((w) => w.join(" "));
    fc.assert(
      fc.property(
        fc.array(proseLine, { minLength: 1, maxLength: 5 }),
        (lines) => {
          const html = renderMarkdown(lines.join("\n"));
          const text = html
            .replace(/<\/p>/g, "\n")
            .replace(/<[^>]+>/g, "")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&");
          expect(text).toBe(lines.map((l) => `${l}\n`).join(""));
        },
      ),
      RUNS,
    );
  });

  it("[invariant] every list the renderer opens it also closes, and every item sits inside one", () => {
    const line = fc.oneof(
      word.map((w) => `- ${w || "x"}`),
      word.map((w) => `* ${w || "x"}`),
      fc
        .tuple(fc.integer({ min: 0, max: 99 }), word)
        .map(([n, w]) => `${n}. ${w || "x"}`),
      word,
      fc.constant(""),
    );
    fc.assert(
      fc.property(fc.array(line, { maxLength: 12 }), (lines) => {
        const html = renderMarkdown(lines.join("\n"));
        let depth = 0;
        for (const m of html.matchAll(/<(\/?)(ul|ol|li)\b/g)) {
          if (m[2] === "li") {
            if (!m[1]) expect(depth).toBe(1);
          } else {
            depth += m[1] ? -1 : 1;
            expect(depth === 0 || depth === 1).toBe(true);
          }
        }
        expect(depth).toBe(0);
        const items = lines.filter((l) => /^([-*]|\d+\.)\s+\S/.test(l)).length;
        expect((html.match(/<li /g) ?? []).length).toBe(items);
      }),
      RUNS,
    );
  });
});

describe("renderMarkdown: links and emphasis", () => {
  const host = fc.constantFrom(
    "example.com",
    "shop.example.co.in",
    "a.b",
    "localhost:3000",
  );
  const pathChars =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/_-.~%=&?#*+@".split(
      "",
    );
  /** An ASCII URL that ends in a letter, digit or slash. */
  const bareUrl = fc
    .tuple(
      fc.constantFrom("http", "https"),
      host,
      fc
        .array(fc.constantFrom(...pathChars), { maxLength: 20 })
        .map((c) => c.join("")),
      fc.constantFrom("", "a", "9", "/"),
    )
    .map(([scheme, h, path, end]) =>
      path ? `${scheme}://${h}/${path}${end || "z"}` : `${scheme}://${h}`,
    );
  const plainWord = fc.constantFrom(
    "see",
    "the",
    "page",
    "at",
    "and",
    "नमस्ते",
  );
  const trailing = fc.constantFrom(
    "",
    ".",
    ",",
    "!",
    "?",
    ";",
    ":",
    ").",
    "...",
  );

  it("[fix fe0288a] every plain http(s) address in prose becomes exactly one link to exactly that address, with sentence punctuation left outside", () => {
    const piece = fc.oneof(
      plainWord.map((w) => ({ url: null as string | null, text: w })),
      fc
        .tuple(bareUrl, trailing)
        .map(([url, t]) => ({ url: url as string | null, text: url + t })),
    );
    fc.assert(
      fc.property(fc.array(piece, { minLength: 1, maxLength: 8 }), (pieces) => {
        const html = renderMarkdown(pieces.map((p) => p.text).join(" "));
        const urls = pieces.flatMap((p) => (p.url ? [p.url] : []));
        const found = anchors(html);
        expect(found.map((a) => a.href)).toEqual(urls.map(esc));
        expect(found.map((a) => a.label)).toEqual(urls.map(esc));
      }),
      { numRuns: 500 },
    );
  });

  it("[fix fe0288a] an underscore or asterisk inside an address is never read as emphasis", () => {
    fc.assert(
      fc.property(bareUrl, plainWord, (url, w) => {
        const html = renderMarkdown(`${w} ${url} ${w}`);
        expect(html).not.toContain("<em>");
        expect(html).not.toContain("<strong");
      }),
      { numRuns: 500 },
    );
  });

  it("[fix fe0288a] a markdown link is still one link: its address is not linked a second time and its label is kept", () => {
    fc.assert(
      fc.property(
        bareUrl,
        plainWord,
        fc.boolean(),
        (url, label, urlAsLabel) => {
          fc.pre(!url.includes(")"));
          const shown = urlAsLabel ? url : label;
          const found = anchors(renderMarkdown(`go [${shown}](${url}) now`));
          expect(found).toEqual([{ href: esc(url), label: esc(shown) }]);
        },
      ),
      RUNS,
    );
  });

  it("[fix ea1daac] bold, italic, code and list markers around a word become that formatting around exactly that word", () => {
    const w = fc.constantFrom("word", "two words", "x1", "नमस्ते", "5 < 6");
    fc.assert(
      fc.property(w, (t) => {
        const e = esc(t);
        expect(renderMarkdown(`a **${t}** b`)).toContain(
          `<strong style="font-weight:600;">${e}</strong>`,
        );
        expect(renderMarkdown(`a __${t}__ b`)).toContain(
          `<strong style="font-weight:600;">${e}</strong>`,
        );
        expect(renderMarkdown(`a *${t}* b`)).toContain(`<em>${e}</em>`);
        expect(renderMarkdown(`a _${t}_ b`)).toContain(`<em>${e}</em>`);
        expect(renderMarkdown(`a \`${t}\` b`)).toMatch(
          new RegExp(
            `<code [^>]*>${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</code>`,
          ),
        );
        expect(renderMarkdown(`- ${t}\n- ${t}`)).toBe(
          `<ul style="list-style:disc;padding-left:1.25rem;margin:0.25rem 0;"><li style="margin:2px 0;">${e}</li><li style="margin:2px 0;">${e}</li></ul>`,
        );
      }),
      { numRuns: 50 },
    );
  });

  // Code spans are swapped for a placeholder before links are parsed, and the
  // placeholders are put back in ONE pass (simple-markdown.ts:95), so a code
  // span inside a link label is never restored: the visitor sees the bare
  // placeholder index ("0", wrapped in two private-use characters) instead of
  // the code. Expected label: <code ...>npm install</code>.
  // A regression from fe0288a, which introduced the placeholders: the same
  // input renders correctly on the renderer as it was before that commit.
  it.failing(
    "[counterexample] a code span used as a link label is shown as code",
    () => {
      const html = renderMarkdown("[`npm install`](https://example.com/docs)");
      expect(html).toContain("npm install");
    },
  );

  // Same single-pass restore: a backtick pair inside the address is held as
  // code first, so the href points at ".../\uE0000\uE000" instead of the
  // address that was written.
  it.failing(
    "[counterexample] a markdown link whose address contains a backtick pair keeps its address",
    () => {
      const html = renderMarkdown("[docs](https://example.com/`a`/b)");
      expect(html).not.toContain("\uE000");
    },
  );
});

describe("stripTrailingIncompleteMarkdown (streaming)", () => {
  const prose = fc
    .array(fc.constantFrom("See", "the", "docs", "here:", "ok.", "नमस्ते"), {
      maxLength: 6,
    })
    .map((w) => w.join(" "));
  const label = fc.constantFrom("Impress PMS", "docs", "a", "");
  const url = fc.constantFrom(
    "https://example.com",
    "https://example.com/a_b?c=d",
    "http://x.y/z",
  );

  it("[fix 55263a5] it only ever trims the end: the result is a prefix of the text", () => {
    fc.assert(
      fc.property(fc.oneof(markdown, fc.string()), (text) => {
        expect(text.startsWith(stripTrailingIncompleteMarkdown(text))).toBe(
          true,
        );
      }),
      { numRuns: 500 },
    );
  });

  it("[fix 55263a5] while a link is arriving, no frame ever shows a piece of its syntax; when it completes it appears whole", () => {
    fc.assert(
      fc.property(prose, label, url, (before, l, u) => {
        const link = `[${l}](${u})`;
        const head = before ? `${before} ` : "";
        for (let i = 1; i < link.length; i++) {
          const shown = stripTrailingIncompleteMarkdown(
            head + link.slice(0, i),
          );
          // "[label]" alone is finished prose and may show; nothing else may.
          const isBareBracket = i === l.length + 2;
          expect(shown).toBe(isBareBracket ? head + link.slice(0, i) : head);
        }
        expect(stripTrailingIncompleteMarkdown(head + link)).toBe(head + link);
      }),
      RUNS,
    );
  });

  it("[fix a9b84af] text that ends in a finished bracketed phrase is shown in full", () => {
    fc.assert(
      fc.property(prose, label, (before, l) => {
        const text = `${before} [${l}]`;
        expect(stripTrailingIncompleteMarkdown(text)).toBe(text);
      }),
      RUNS,
    );
  });

  it("[fix 55263a5] an inline code span or a code fence still open at the end is hidden from its opening mark", () => {
    fc.assert(
      fc.property(
        prose,
        fc.constantFrom("`", "```"),
        fc.constantFrom("", "npm i", "x = 1"),
        (before, mark, code) => {
          const head = before ? `${before} ` : "";
          expect(stripTrailingIncompleteMarkdown(head + mark + code)).toBe(
            head,
          );
          const closed = head + mark + code + mark;
          expect(stripTrailingIncompleteMarkdown(closed)).toBe(closed);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] text with no bracket and no backtick is never trimmed", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !/[[`]/.test(s)),
        (text) => {
          expect(stripTrailingIncompleteMarkdown(text)).toBe(text);
        },
      ),
      RUNS,
    );
  });
});
