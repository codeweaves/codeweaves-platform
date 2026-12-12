/**
 * Property tests for transactional email HTML: the escaper, the fixed layout,
 * template rendering and the text/plain alternative. Title prefixes are
 * explained in injection-detector.property.spec.ts.
 */
import fc from "fast-check";
import type { ConfigService } from "@nestjs/config";

import {
  EMAIL_BRAND,
  buildEmailLayout,
  escapeHtml,
  type EmailBrand,
} from "@/services/email-layout";
import { TEMPLATE_VARIABLES } from "@/services/email-template.registry";
import { EmailTemplateService } from "@/services/email-template.service";
import { htmlToText } from "@/services/email-template.service";
import type { PrismaService } from "@/services/prisma.service";

import { RUNS, anyText, unicodeText } from "./support";

// --- Generators --------------------------------------------------------------

/** Values an attacker controls: organization, agent and visitor names. */
const hostileValue = fc.oneof(
  fc.constantFrom(
    "<script>alert(1)</script>",
    '"><img src=x onerror=alert(1)>',
    "' onmouseover='alert(1)",
    "Tom & Jerry <Co>",
    "&lt;b&gt;",
    "&amp;amp;",
    "{{agentName}}",
    "{{ orgName }}",
    "</td></tr></table>",
    "line one\r\nBcc: evil@example.com",
    "<!--",
    "]]>",
  ),
  unicodeText(30),
  fc
    .array(
      fc.constantFrom(
        "<",
        ">",
        '"',
        "'",
        "&",
        "a",
        " ",
        "{{",
        "}}",
        ";",
        "#39",
        "lt",
      ),
      {
        maxLength: 12,
      },
    )
    .map((a) => a.join("")),
);

/** One line of ordinary text with single spaces, as a person would type it. */
const plainLine = fc
  .array(
    fc.constantFrom(
      "Acme",
      "Tom & Jerry",
      "<Co>",
      "a<b",
      "x > y",
      '"quoted"',
      "it's",
      "&lt;",
      "&amp;",
      "&amp;lt;",
      "&nbsp;",
      "&#39;",
      "&quot;",
      "<script>",
      "</p>",
      "नमस्ते",
      "50%",
    ),
    { minLength: 1, maxLength: 8 },
  )
  .map((a) => a.join(" "));

const benignHtml = fc.constantFrom(
  "<p>Hello</p>",
  "<div>Dear customer,</div>",
  "plain words",
  "<br>",
  "<h1>Title</h1>",
  '<a href="https://example.com">link</a>',
  "\n",
  " ",
);

const randomCase = (s: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((up) => [...s].map((c, i) => (up[i] ? c.toUpperCase() : c)).join(""));

/** A <script> or <style> block in every spelling a browser would accept. */
const hiddenBlock = (marker: string, last = false): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom("script", "style").chain(randomCase),
      fc.constantFrom(
        "",
        " ",
        "\n",
        ' type="text/x"',
        "\tdefer",
        " /",
        '\n media="all"',
      ),
      fc.constantFrom(
        "",
        "/* c */",
        "<b>",
        "a > b",
        "</",
        "<!--",
        "</p>",
        "<script",
      ),
      fc.constantFrom("", " ", "\n", "\t\n bar", ' x="y"'),
      // "</script" with no ">" only closes a block at the very end of the
      // document, so that spelling is used for a last block only.
      last
        ? fc.constantFrom("closed", "unclosed", "no-gt")
        : fc.constantFrom("closed", "unclosed"),
    )
    .map(([tag, attrs, noise, closeAttrs, ending]) => {
      const open = `<${tag}${attrs}>`;
      const body = `${noise}${marker}${noise}`;
      if (ending === "unclosed") return open + body;
      if (ending === "no-gt") return `${open}${body}</${tag}${closeAttrs}`;
      return `${open}${body}</${tag}${closeAttrs}>`;
    });

// --- escapeHtml --------------------------------------------------------------

describe("escapeHtml properties", () => {
  const decode = (s: string): string =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");

  it("[invariant] escaped text has no markup characters, and decodes back to exactly the original", () => {
    fc.assert(
      fc.property(fc.oneof(hostileValue, anyText(60)), (value) => {
        const escaped = escapeHtml(value);
        expect(escaped).not.toMatch(/[<>"']/);
        // every & starts one of the five entities
        expect(escaped.replace(/&(?:amp|lt|gt|quot|#39);/g, "")).not.toContain(
          "&",
        );
        expect(decode(escaped)).toBe(value);
      }),
      { numRuns: RUNS * 2 },
    );
  });
});

// --- htmlToText --------------------------------------------------------------

describe("htmlToText properties", () => {
  it("[fix 82cc6ef] no complete tag survives, however tags are nested, split or left open", () => {
    const soup = fc
      .array(
        fc.constantFrom(
          "<",
          ">",
          "<<",
          ">>",
          "<b>",
          "</b>",
          "<p>",
          "</p >",
          "<scr",
          "ipt>",
          "<script>",
          "</script>",
          "<sty",
          "le>",
          "<style>",
          "</style\n>",
          "<a href='x'>",
          "<br/>",
          "text",
          " ",
          "\n",
          "<!--",
          "-->",
          "</",
        ),
        { maxLength: 16 },
      )
      .map((a) => a.join(""));
    fc.assert(
      fc.property(soup, (html) => {
        expect(htmlToText(html)).not.toMatch(/<[^>]*>/);
      }),
      { numRuns: RUNS * 2 },
    );
  });

  it("[fix e603b30] [fix e628624] the contents of a script or style block never reach the text part", () => {
    const marker = "ZQXJMARK";
    fc.assert(
      fc.property(
        fc.array(benignHtml, { maxLength: 4 }),
        hiddenBlock(marker),
        fc.array(benignHtml, { maxLength: 4 }),
        fc.option(hiddenBlock(marker, true), { nil: "" }),
        (before, block, after, second) => {
          const text = htmlToText(
            before.join("") + block + after.join("") + second,
          );
          expect(text).not.toContain(marker);
          expect(text).not.toMatch(/<\/?(?:script|style)\b[^>]*>/i);
        },
      ),
      { numRuns: RUNS * 2 },
    );
  });

  it("[fix e603b30] a tag that only starts like script or style is ordinary markup: its text is kept", () => {
    fc.assert(
      fc.property(
        fc
          .constantFrom(
            "scripts",
            "scripting",
            "styles",
            "styled",
            "stylesheet",
          )
          .chain(randomCase),
        fc.constantFrom("kept words", "नमस्ते", "a b c"),
        (tag, inner) => {
          expect(
            htmlToText(`<p>start</p><${tag}>${inner}</${tag}><p>end</p>`),
          ).toBe(`start\n${inner}end`);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[fix c84f3f4] an escaped value comes back as exactly the text that was typed (entities decoded once, never twice)", () => {
    fc.assert(
      fc.property(
        plainLine,
        fc.constantFrom("", "<p>", "<div>", '<td style="x">'),
        (value, open) => {
          const close = open ? `</${open.slice(1).split(/[ >]/)[0]}>` : "";
          expect(htmlToText(open + escapeHtml(value) + close)).toBe(value);
        },
      ),
      { numRuns: RUNS * 2 },
    );
  });

  it("[invariant] any input gives tidy text: no tabs, no double spaces, no untrimmed lines", () => {
    const hostile = fc.oneof(
      anyText(300),
      fc
        .tuple(
          fc.constantFrom(
            "<",
            "<<",
            "<script",
            "<script>",
            "</script",
            "<style></style>",
            "<scripts",
            "&amp;",
            "<a<b>>",
            " \n",
          ),
          fc.constantFrom("", ">", "x", "</style>"),
        )
        // Kept small on purpose: the tag regexes are quadratic on a long run
        // of "<" with no ">" (about 3 s at 80,000 characters). Template HTML
        // is written by a SUPER_ADMIN and values are escaped, so that input
        // is not reachable from outside; it is noted, not asserted.
        .map(
          ([piece, tail]) =>
            piece.repeat(Math.ceil(3_000 / piece.length)) + tail,
        ),
    );
    fc.assert(
      fc.property(hostile, (html) => {
        const text = htmlToText(html);
        expect(text).not.toMatch(/\t| {2,}/);
        expect(text).toBe(text.trim());
        for (const line of text.split("\n")) expect(line).toBe(line.trim());
      }),
      { numRuns: 100 },
    );
  });

  // email-template.service.ts says the scan is "unconditionally complete" and
  // that a nested construct "can't reconstruct a tag". stripTagBlocks makes
  // one left-to-right pass: removing an inner empty block joins "<scr" and
  // "ipt>" into a fresh <script> opener that the pass has already moved past.
  // The generic tag strip then removes the tags but keeps the block's body.
  // Low impact (text/plain part, admin-authored templates, escaped values).
  // Expected: "". Actual: "MARKER".
  it.failing(
    "[counterexample] an empty script block inside a split script tag leaks the outer block's contents",
    () => {
      expect(
        htmlToText("<scr<script></script>ipt>MARKER</script>"),
      ).not.toContain("MARKER");
    },
  );

  // A block is closed by the first "</style" or "</script" PREFIX: the opener
  // gets a tag-boundary check ("<styles>" is not a style block) but the closer
  // does not, so "</styles>" inside the block ends it early and the rest of
  // the block is treated as content. Low impact, as above.
  // Expected: "". Actual: "MARKER".
  it.failing(
    "[counterexample] a longer closing tag name inside a style block ends the block early",
    () => {
      expect(htmlToText("<style></styles>MARKER</style>")).not.toContain(
        "MARKER",
      );
    },
  );

  // The code collapses 3+ newlines to one blank line, but does it BEFORE it
  // trims each line, so blank lines that held only indentation are not
  // collapsed. Cosmetic: extra blank lines in the text part of an indented
  // template. Expected: "a\n\nb". Actual: "a\n\n\n\nb".
  it.failing(
    "[counterexample] blank lines that contain only spaces are not collapsed to one",
    () => {
      expect(htmlToText("<p>a</p>\n  \n  \n  <p>b</p>")).not.toMatch(/\n{3,}/);
    },
  );
});

// --- buildEmailLayout --------------------------------------------------------

describe("buildEmailLayout properties", () => {
  const tagNames = (html: string): string[] =>
    [...html.matchAll(/<(\/?[a-zA-Z!][a-zA-Z0-9]*)[^>]*>/g)].map((m) =>
      m[1]!.toLowerCase(),
    );
  const hrefs = (html: string): string[] =>
    [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);

  const brandArb: fc.Arbitrary<EmailBrand> = fc.record({
    productName: hostileValue,
    legalName: hostileValue,
    address: fc.oneof(fc.constant(""), hostileValue),
    supportEmail: fc.oneof(
      fc.constantFrom(
        "support@getklivo.com",
        "",
        "not an email",
        'a"b@x.com',
        "a@b@c",
        "<a>@x.com",
      ),
      hostileValue,
    ),
    websiteUrl: fc.oneof(
      fc.constantFrom(
        "https://getklivo.com",
        'https://x.com/" onclick="alert(1)',
        "javascript:alert(1)",
        "http://plain.example",
        " https://leading.space",
        "",
      ),
      hostileValue,
    ),
    privacyPolicyUrl: fc.oneof(
      fc.constantFrom(
        "https://getklivo.com/privacy",
        "data:text/html,x",
        "",
        "HTTPS://UP.CASE/p",
      ),
      hostileValue,
    ),
    logoPath: fc.constant("/email/klivo-logo.png"),
  });

  it("[invariant] no brand value can add, remove or rename a tag, and every link is https or mailto", () => {
    fc.assert(
      fc.property(
        brandArb,
        fc.integer({ min: 2000, max: 9999 }),
        (brand, year) => {
          const { before, after } = buildEmailLayout(
            "https://app.example.com",
            brand,
            year,
          );
          // Same layout with harmless values in the same optional slots.
          const reference = buildEmailLayout(
            "https://app.example.com",
            {
              ...EMAIL_BRAND,
              address: brand.address ? "1 Main Road" : "",
              supportEmail: /^[^\s@<>"]+@[^\s@<>"]+$/.test(brand.supportEmail)
                ? "help@example.com"
                : "",
              websiteUrl: /^https:\/\//i.test(brand.websiteUrl)
                ? "https://example.com"
                : "",
              privacyPolicyUrl: /^https:\/\//i.test(brand.privacyPolicyUrl)
                ? "https://example.com/p"
                : "",
            },
            year,
          );
          expect(tagNames(before)).toEqual(tagNames(reference.before));
          expect(tagNames(after)).toEqual(tagNames(reference.after));
          for (const href of hrefs(before + after)) {
            expect(href).toMatch(/^(?:https:\/\/|mailto:)/i);
          }
          expect(after).toContain(`© ${year} `);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] the logo address has exactly one slash between the dashboard origin and the path", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "https://app.example.com",
          "http://localhost:3000",
          "https://x.in/base",
        ),
        fc.nat({ max: 5 }),
        (origin, slashes) => {
          const { before } = buildEmailLayout(origin + "/".repeat(slashes));
          expect(before).toContain(`src="${origin}/email/klivo-logo.png"`);
        },
      ),
      { numRuns: 50 },
    );
  });
});

// --- EmailTemplateService.render ---------------------------------------------

describe("EmailTemplateService.render properties", () => {
  const DASHBOARD = "https://app.example.com";
  const layout = buildEmailLayout(DASHBOARD);
  const KEY = "HANDOVER_REQUESTED" as const;
  const declared: readonly string[] = TEMPLATE_VARIABLES[KEY].map((v) => v.key);

  it("[proved: exhaustive] the property templates only use variables the registry declares for this key", () => {
    for (const name of ["orgName", "agentName", "conversationUrl"]) {
      expect(declared).toContain(name);
    }
    for (const name of [
      "typo",
      "OrgName",
      "constructor",
      "toString",
      "hasOwnProperty",
    ]) {
      expect(declared).not.toContain(name);
    }
  });

  const findUnique = jest.fn();
  const makeService = (): EmailTemplateService =>
    new EmailTemplateService(
      { emailTemplate: { findUnique } } as unknown as PrismaService,
      {
        get: (k: string) => (k === "DASHBOARD_URL" ? DASHBOARD : undefined),
      } as unknown as ConfigService,
    );

  const placeholder = (name: string): fc.Arbitrary<string> =>
    fc.constantFrom(`{{${name}}}`, `{{ ${name} }}`, `{{${name}  }}`);
  const templateBody = fc
    .array(
      fc.oneof(
        fc.constantFrom(
          "<p>Hi ",
          "</p>",
          "<strong>",
          "</strong>",
          " needs you. ",
          "<br>",
          "नमस्ते ",
        ),
        placeholder("orgName"),
        placeholder("agentName"),
        fc
          .constantFrom(
            "typo",
            "OrgName",
            "constructor",
            "toString",
            "hasOwnProperty",
          )
          .chain(placeholder),
        fc.constant('<a href="{{conversationUrl}}">Open</a>'),
      ),
      { minLength: 1, maxLength: 10 },
    )
    .map((a) => a.join(""));

  const urlValue = fc.constantFrom(
    "https://app.example.com/inbox?n=1&x=2",
    "http://plain.example/a",
    "mailto:help@example.com",
    "javascript:alert(1)",
    " javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>1</script>",
    "vbscript:x",
    "//evil.example",
    '" onclick="alert(1)',
    "",
  );

  const count = (haystack: string, needle: string): number =>
    haystack.split(needle).length - 1;

  it("[invariant] values can never add markup, break an attribute, run a second substitution, or touch the frame", async () => {
    await fc.assert(
      fc.asyncProperty(
        templateBody,
        hostileValue,
        hostileValue,
        urlValue,
        async (html, orgName, agentName, conversationUrl) => {
          findUnique.mockResolvedValue({
            subject: "{{agentName}} for {{orgName}}",
            html,
          });
          const out = await makeService().render(KEY, {
            orgName,
            agentName,
            conversationUrl,
          });

          // 6eac92e: the body sits between the two fixed halves, untouched.
          expect(out.html.startsWith(layout.before)).toBe(true);
          expect(out.html.endsWith(layout.after)).toBe(true);
          const body = out.html.slice(
            layout.before.length,
            out.html.length - layout.after.length,
          );

          // The body is the template with each placeholder replaced by text.
          for (const ch of ["<", ">", '"', "'"]) {
            expect(count(body, ch)).toBe(count(html, ch));
          }
          // A link value is http(s), mailto or "#": never script.
          for (const m of body.matchAll(/href="([^"]*)"/g)) {
            expect(m[1]).toMatch(/^(?:https?:|mailto:|#$)/i);
          }
          // Header injection: the subject is always one line.
          expect(out.subject).not.toMatch(/[\r\n]/);
          expect(out.text).toBe(htmlToText(out.html));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] a value that looks like a placeholder is printed, not substituted again; unknown placeholders print nothing", async () => {
    const SECRET = "QZAGENTVALUE";
    await fc.assert(
      fc.asyncProperty(
        templateBody,
        fc.constantFrom(
          "{{agentName}}",
          "{{ agentName }}",
          "x {{agentName}} y",
          "{{{{agentName}}}}",
        ),
        async (html, orgName) => {
          findUnique.mockResolvedValue({ subject: "s {{orgName}}", html });
          const out = await makeService().render(KEY, {
            orgName,
            agentName: SECRET,
            conversationUrl: "https://app.example.com/x",
          });
          const body = out.html.slice(
            layout.before.length,
            out.html.length - layout.after.length,
          );
          const agentSlots = [...html.matchAll(/\{\{\s*agentName\s*\}\}/g)]
            .length;
          expect(count(body, SECRET)).toBe(agentSlots);
          expect(out.subject).not.toContain(SECRET);
          // Nothing declared or undeclared is left as a raw template slot
          // except the literal text of the orgName value itself.
          const orgSlots = [...html.matchAll(/\{\{\s*orgName\s*\}\}/g)].length;
          expect(count(body, "{{")).toBe(orgSlots * count(orgName, "{{"));
        },
      ),
      { numRuns: RUNS },
    );
  });

  // email-template.registry.ts: "any {{placeholder}} not listed here renders
  // as an empty string ... rather than leaking a raw {{foo}} into a customer's
  // inbox". Only names shaped like identifiers are recognised as placeholders
  // at all, so the most likely typos of a real name (a dash, a dot, a space
  // inside) are sent as written. Expected body: "<p>Hi </p>".
  // Actual: "<p>Hi {{org-name}}</p>".
  it.failing(
    "[counterexample] a mistyped placeholder with a dash in its name reaches the inbox raw",
    async () => {
      findUnique.mockResolvedValue({
        subject: "s",
        html: "<p>Hi {{org-name}}</p>",
      });
      const out = await makeService().render(KEY, { orgName: "Acme" });
      expect(out.html).not.toContain("{{");
    },
  );

  it("[fix c84f3f4] the text part shows each value exactly as the customer typed it", async () => {
    await fc.assert(
      fc.asyncProperty(plainLine, plainLine, async (orgName, agentName) => {
        findUnique.mockResolvedValue({
          subject: "{{orgName}}",
          html: "<p>ORG[{{orgName}}]</p><p>AGENT[{{agentName}}]</p>",
        });
        const out = await makeService().render(KEY, { orgName, agentName });
        expect(out.text).toContain(`ORG[${orgName}]\nAGENT[${agentName}]`);
        // The subject is a plain-text header: never HTML-escaped.
        expect(out.subject).toBe(orgName);
      }),
      { numRuns: RUNS },
    );
  });
});
