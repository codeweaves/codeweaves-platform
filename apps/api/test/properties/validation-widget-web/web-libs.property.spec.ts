/**
 * Properties of the dashboard's pure helpers (apps/web): the route to
 * permission table, visitor and role labels, number formatting and the
 * analytics CSV export.
 */
import fc from "fast-check";
import {
  adminNavigation,
  isWithinRoute,
  navigation,
  requiredPermissionFor,
} from "../../../../web/components/layout/dashboard-routes";
import { visitorLabel } from "../../../../web/lib/visitor-label";
import {
  accountRoleLabel,
  formatRoleKey,
} from "../../../../web/lib/role-label";
import {
  formatDuration,
  formatPercentage,
} from "../../../../web/lib/format-utils";

const RUNS = { numRuns: 200 };
const ROUTES = [...navigation, ...adminNavigation];
const segment = fc.constantFrom(
  "agents",
  "agentsx",
  "new",
  "123e4567-e89b-12d3-a456-426614174000",
  "admin",
  "usage",
  "utilities",
  "email",
  "settings",
  "..",
  "",
);

describe("dashboard routes: one table for the sidebar and the page guard", () => {
  it("[proved: exhaustive] every entry of the table has a permission, a unique /dashboard path, and guards its own page with its own permission", () => {
    expect(new Set(ROUTES.map((r) => r.href)).size).toBe(ROUTES.length);
    for (const route of ROUTES) {
      expect(route.requires.length).toBeGreaterThan(0);
      expect(
        route.requires === "all" ||
          /^[A-Za-z]+:[A-Za-z]+$/.test(route.requires),
      ).toBe(true);
      expect(isWithinRoute(route.href, "/dashboard")).toBe(true);
      expect(requiredPermissionFor(route.href)).toBe(route.requires);
      expect(requiredPermissionFor(`${route.href}/`)).toBe(route.requires);
    }
    // Only the dashboard home is open to everyone signed in.
    expect(
      ROUTES.filter((r) => r.requires === "all").map((r) => r.href),
    ).toEqual(["/dashboard"]);
  });

  it("[proved: exhaustive] the match is unambiguous: for every pair of entries where one path lies inside the other, the inner (longer) entry decides", () => {
    for (const outer of ROUTES) {
      for (const inner of ROUTES) {
        if (inner === outer || !isWithinRoute(inner.href, outer.href)) continue;
        expect(inner.href.length).toBeGreaterThan(outer.href.length);
        expect(requiredPermissionFor(`${inner.href}/x`)).toBe(inner.requires);
      }
    }
  });

  it("[fix b47395b] any page below a gated section needs that section's permission (or a more specific section's); a deep link is never open to everyone", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROUTES.filter((r) => r.requires !== "all")),
        fc.array(segment, { maxLength: 4 }),
        (route, below) => {
          const path = [route.href, ...below].join("/");
          const required = requiredPermissionFor(path);
          expect(required).not.toBe("all");
          const deciding = ROUTES.filter(
            (r) => r.requires === required && isWithinRoute(path, r.href),
          );
          expect(deciding.length).toBeGreaterThan(0);
          expect(deciding.some((r) => isWithinRoute(r.href, route.href))).toBe(
            true,
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("[invariant] the required permission is that of the longest entry containing the path, and a look-alike path (same prefix, no slash) is not inside a section", () => {
    const byLength = [...ROUTES].sort((a, b) => b.href.length - a.href.length);
    fc.assert(
      fc.property(
        fc.oneof(
          fc.array(segment, { maxLength: 5 }).map((s) => `/${s.join("/")}`),
          fc
            .tuple(
              fc.constantFrom(...ROUTES),
              fc.array(segment, { maxLength: 3 }),
            )
            .map(([r, s]) => [r.href, ...s].join("/")),
          fc
            .tuple(
              fc.constantFrom(...ROUTES),
              fc.constantFrom("x", "-old", "2"),
            )
            .map(([r, tail]) => r.href + tail),
        ),
        (path) => {
          const owner = byLength.find(
            (r) => path === r.href || path.startsWith(`${r.href}/`),
          );
          expect(requiredPermissionFor(path)).toBe(owner?.requires ?? "all");
        },
      ),
      { numRuns: 500 },
    );
    for (const route of ROUTES.filter((r) => r.href !== "/dashboard")) {
      expect(isWithinRoute(`${route.href}x`, route.href)).toBe(false);
    }
  });
});

describe("visitorLabel", () => {
  it("[fix 273386e] a visitor id is shown only for WhatsApp (the phone number); a hashed device id from any other channel is never shown", () => {
    const id = fc.oneof(
      fc.constantFrom("vd_9f8a7b6c", "vh_112233", "+919876543210", " ", ""),
      fc.string({ maxLength: 20 }),
      fc.constantFrom(null, undefined),
    );
    const source = fc.oneof(
      fc.constantFrom("WIDGET", "DEMO", "VOICE", "WHATSAPP", "whatsapp", ""),
      fc.constantFrom(null, undefined),
      fc.string({ maxLength: 10 }),
    );
    fc.assert(
      fc.property(source, id, (s, v) => {
        const label = visitorLabel(s, v);
        expect(label.length).toBeGreaterThan(0);
        if (s === "WHATSAPP" && v && v.trim()) expect(label).toBe(v.trim());
        else expect(label).toBe("Visitor");
      }),
      { numRuns: 500 },
    );
  });
});

describe("role labels", () => {
  const name = fc
    .array(fc.constantFrom("owner", "super", "admin", "inbox", "agent", "x"), {
      minLength: 1,
      maxLength: 3,
    })
    .map((w) => w.join("_"));
  const roleKey = fc
    .tuple(fc.constantFrom("org", "platform"), name)
    .map(([scope, n]) => `${scope}.${n}`);

  it("[invariant] a role key is shown as its name in capitalised words, without the scope, dots or underscores", () => {
    fc.assert(
      fc.property(roleKey, (key) => {
        const label = formatRoleKey(key);
        const words = key.slice(key.indexOf(".") + 1).split("_");
        expect(label).toBe(
          words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" "),
        );
        expect(label).not.toMatch(/[._]/);
        expect(label).not.toMatch(/^(Org|Platform) /);
      }),
      RUNS,
    );
  });

  it("[invariant] the account line is never empty: scope when there are no roles, all roles up to two, the first plus a count beyond that", () => {
    fc.assert(
      fc.property(
        fc.array(roleKey, { maxLength: 6 }),
        fc.constantFrom("PLATFORM", "ORG", undefined),
        (roleKeys, accessScope) => {
          const label = accountRoleLabel({ roleKeys, accessScope })!;
          expect(label.length).toBeGreaterThan(0);
          if (roleKeys.length === 0) {
            expect(label).toBe(
              accessScope === "PLATFORM" ? "Platform" : "Organization",
            );
          } else if (roleKeys.length <= 2) {
            expect(label).toBe(roleKeys.map(formatRoleKey).join(", "));
          } else {
            expect(label).toBe(
              `${formatRoleKey(roleKeys[0]!)} +${roleKeys.length - 1} more`,
            );
          }
        },
      ),
      RUNS,
    );
    expect(accountRoleLabel(null)).toBeNull();
    expect(accountRoleLabel(undefined)).toBeNull();
  });
});

describe("number formatting", () => {
  it("[invariant] a duration reads in ms below one second and in seconds with one decimal from there; a percentage always has one decimal", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: 5_000_000 }),
          fc.double({ min: 0, max: 5_000_000, noNaN: true }),
        ),
        fc.double({ min: -1000, max: 1000, noNaN: true }),
        (ms, pct) => {
          const d = formatDuration(ms);
          if (ms < 1000) expect(d).toMatch(/^\d{1,4}ms$/);
          else expect(d).toMatch(/^\d+\.\ds$/);
          expect(formatPercentage(pct)).toMatch(/^-?\d+\.\d%$/);
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ------------------------------------------------------------- CSV export
//
// export-utils.ts cannot be imported statically: its type-only import of
// "@/hooks/use-analytics" does not resolve under the API's tsconfig. It is
// loaded at run time (where that import is erased) and typed here.

interface Kpi {
  value: number | null;
  trend: number | null;
}
interface ExportData {
  summary: {
    period: { start: string; end: string };
    fallbackConfigured: boolean;
    kpis: Record<string, Kpi>;
  };
  agents: {
    agentId: string;
    agentName: string;
    conversations: number;
    messages: number;
    avgResponseTimeMs: number;
    queriesRaised: number;
  }[];
}
type ExportToCsv = (data: ExportData, filename: string) => void;

const EXPORT_UTILS = ["..", "..", "..", "..", "web", "lib", "export-utils"];

/** Run the real exportToCsv and return the text it would download. */
async function exportedCsv(data: ExportData): Promise<string> {
  const path = `${__dirname}/${EXPORT_UTILS.join("/")}`;
  const { exportToCsv } = (await import(path)) as { exportToCsv: ExportToCsv };
  let blob: Blob | undefined;
  const globals = globalThis as unknown as {
    document?: unknown;
    URL: { createObjectURL: unknown; revokeObjectURL: unknown };
  };
  const saved = {
    document: globals.document,
    create: globals.URL.createObjectURL,
    revoke: globals.URL.revokeObjectURL,
  };
  globals.document = {
    createElement: () => ({ click: () => undefined }),
  };
  globals.URL.createObjectURL = (b: Blob) => {
    blob = b;
    return "blob:test";
  };
  globals.URL.revokeObjectURL = () => undefined;
  try {
    exportToCsv(data, "export.csv");
  } finally {
    globals.document = saved.document;
    globals.URL.createObjectURL = saved.create;
    globals.URL.revokeObjectURL = saved.revoke;
  }
  // Decoded by hand: Blob.text() would drop the byte-order mark.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    await blob!.arrayBuffer(),
  );
}

/** RFC 4180 reader: quoted cells, doubled quotes, LF inside quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

const kpi = { value: 1, trend: null };
const summary: ExportData["summary"] = {
  period: { start: "2026-12-01", end: "2026-12-11" },
  fallbackConfigured: false,
  kpis: {
    totalUsers: kpi,
    newUsers: kpi,
    returningUsers: kpi,
    userRetentionRate: kpi,
    totalConversations: kpi,
    totalMessagesExchanged: kpi,
    totalMessagesSent: kpi,
    totalMessagesReceived: kpi,
    avgTimeToFirstTokenMs: { value: null, trend: null },
    avgResponseTimeMs: kpi,
    p50ResponseTimeMs: kpi,
    p95ResponseTimeMs: kpi,
    p99ResponseTimeMs: kpi,
    couldntAnswerRate: kpi,
  },
};
const agentRow = (agentName: string) => ({
  agentId: "a",
  agentName,
  conversations: 3,
  messages: 9,
  avgResponseTimeMs: 1200.5,
  queriesRaised: 1,
});
const agentRowsOf = (csv: string): string[][] => {
  const rows = parseCsv(csv);
  return rows.slice(rows.findIndex((r) => r[0] === "Per-Agent Metrics") + 2);
};

describe("analytics CSV export", () => {
  it("[invariant] the export starts with a byte-order mark, has one row per agent in order, and an agent name with commas, quotes or line breaks stays in its own cell", async () => {
    const agentName = fc
      .array(
        fc.oneof(
          fc.constantFrom(
            "Sales",
            "Bot",
            ",",
            '"',
            "\n",
            " ",
            "É",
            "नमस्ते",
            "'",
          ),
          fc.string({ maxLength: 4 }).filter((s) => !s.includes("\r")),
        ),
        { minLength: 1, maxLength: 6 },
      )
      .map((p) => `A${p.join("")}`);
    await fc.assert(
      fc.asyncProperty(
        fc.array(agentName, { maxLength: 30 }),
        async (names) => {
          const csv = await exportedCsv({
            summary,
            agents: names.map(agentRow),
          });
          expect(csv.startsWith("﻿")).toBe(true);
          expect(agentRowsOf(csv)).toEqual(
            names.map((n) => [n, "3", "9", "1200.5", "1"]),
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  // The API's CSV writer (apps/api/src/utils/csv.ts) neutralises a cell that
  // starts with = + - @ so a spreadsheet does not run it as a formula. The
  // dashboard's analytics export has its own escapeCsvField
  // (export-utils.ts:53) with no such guard, and agent names are free text
  // (2 to 100 characters, any characters). Expected: the cell is prefixed
  // with a single quote, as csvCell does. Actual: =HYPERLINK(...) is exported
  // as typed.
  it.failing(
    "[counterexample] an agent name that starts with = is not exported as a spreadsheet formula",
    async () => {
      const csv = await exportedCsv({
        summary,
        agents: [agentRow('=HYPERLINK("https://evil.example","Open")')],
      });
      expect(agentRowsOf(csv)[0]![0]!.startsWith("=")).toBe(false);
    },
  );

  // escapeCsvField quotes a cell for a comma, a quote or a line feed, but not
  // for a carriage return (export-utils.ts:55). RFC 4180, and the API's own
  // NEEDS_QUOTING, treat a bare CR as a line break, so spreadsheets split the
  // agent's row in two. Expected: the name is quoted.
  it.failing(
    "[counterexample] an agent name containing a carriage return is quoted in the export",
    async () => {
      const csv = await exportedCsv({
        summary,
        agents: [agentRow("Sales\rBot")],
      });
      expect(csv).toContain('"Sales\rBot"');
    },
  );
});
