/**
 * Properties of AgentThemesService.patchTheme / updateTheme: the merge that
 * turns a PATCH body into the stored theme, and the version check that stops
 * a stale save. Prisma is replaced by a one-row in-memory store, so these are
 * unit-level statements about the service's own logic (the row lock itself is
 * covered by test/e2e/agent-themes-concurrency.e2e-spec.ts).
 */
import fc from "fast-check";
import { ConflictException, Logger } from "@nestjs/common";
import { AgentThemesService } from "../../../src/services/agent-themes.service";
import type { PermissionCatalogService } from "../../../src/common/rbac/permission-catalog.service";
import type { PrismaService } from "../../../src/services/prisma.service";
import type { AgentLoggerService } from "../../../src/common/logger/agent.logger";
import type { FilesService } from "../../../src/services/files.service";
import type { CurrentUserData } from "../../../src/decorators/current-user.decorator";
import {
  defaultWidgetTheme,
  partialWidgetThemeSchema,
  widgetThemeSchema,
  type PartialWidgetTheme,
  type WidgetTheme,
} from "@repo/validation";
import { themeAndPatch, validTheme } from "./theme-arbitraries";

const RUNS = { numRuns: 200 };
type Json = Record<string, unknown>;
const AGENT_ID = "333e4567-e89b-12d3-a456-426614174000";
const ORG_ID = "123e4567-e89b-12d3-a456-426614174000";

const user = {
  id: "user-1",
  clerkId: "user_1",
  email: "owner@example.com",
  accessScope: "ORG",
  roleKeys: ["org.owner"],
  organizationId: ORG_ID,
  organization: { id: ORG_ID, name: "Org", slug: "org" },
} as unknown as CurrentUserData;

const ALL = ["AgentTheme:UpdateBranding", "AgentTheme:UpdateConsent"];

interface Row {
  agentId: string;
  config: unknown;
  version: number;
}

/** The service over a single stored theme row, plus a log of what it did. */
function harness(initial?: { config: unknown; version: number }) {
  let row: Row | null = initial ? { agentId: AGENT_ID, ...initial } : null;
  const calls: string[] = [];
  let granted = new Set<string>(ALL);

  const tx = {
    $queryRaw: () => {
      calls.push("lock");
      return Promise.resolve([]);
    },
    agentTheme: {
      findUnique: () => {
        calls.push("read");
        return Promise.resolve(row ? { ...row } : null);
      },
      findUniqueOrThrow: () => Promise.resolve({ ...row! }),
      upsert: ({ create }: { create: { config: unknown } }) => {
        calls.push("write");
        row = row
          ? { ...row, config: create.config, version: row.version + 1 }
          : { agentId: AGENT_ID, config: create.config, version: 1 };
        return Promise.resolve({ ...row });
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { version: number };
        data: { config: unknown };
      }) => {
        if (!row || row.version !== where.version) {
          return Promise.resolve({ count: 0 });
        }
        calls.push("write");
        row = { ...row, config: data.config, version: row.version + 1 };
        return Promise.resolve({ count: 1 });
      },
      createMany: ({ data }: { data: { config: unknown } }) => {
        if (row) return Promise.resolve({ count: 0 });
        calls.push("write");
        row = { agentId: AGENT_ID, config: data.config, version: 1 };
        return Promise.resolve({ count: 1 });
      },
    },
  };
  const prisma = {
    agent: {
      findFirst: () =>
        Promise.resolve({ id: AGENT_ID, organizationId: ORG_ID }),
    },
    agentTheme: tx.agentTheme,
    $transaction: (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
  };
  const service = new AgentThemesService(
    prisma as unknown as PrismaService,
    {
      logThemeUpdated: () => Promise.resolve(),
      logThemeReset: () => Promise.resolve(),
      logConsentNoticeUpdated: () => Promise.resolve(),
    } as unknown as AgentLoggerService,
    {
      resolvePermissions: () => granted,
    } as unknown as PermissionCatalogService,
    {
      assertNewUploadsExist: () => Promise.resolve(),
      removeFilesDroppedFromTheme: () => Promise.resolve(),
    } as unknown as FilesService,
  );
  return {
    service,
    calls,
    stored: () => row,
    revoke: (...permissions: string[]) => {
      granted = new Set(ALL.filter((p) => !permissions.includes(p)));
    },
  };
}

/** What the API would hand the service for this body. */
const asPatch = (body: Json): PartialWidgetTheme =>
  partialWidgetThemeSchema.parse(JSON.parse(JSON.stringify(body)));

function leafPaths(patch: Json): string[] {
  return Object.entries(patch).flatMap(([section, value]) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value as Json).map((k) => `${section}.${k}`)
      : [section],
  );
}

function allLeafPaths(theme: WidgetTheme): string[] {
  return leafPaths(theme as unknown as Json);
}

function at(theme: unknown, path: string): unknown {
  const [section, field] = path.split(".");
  const value = (theme as Json)[section!];
  return field === undefined ? value : (value as Json | undefined)?.[field];
}

// Thousands of runs: keep the service's info lines out of the test output.
beforeAll(() => Logger.overrideLogger(false));

describe("AgentThemesService.patchTheme: merge rules (ADR-0016)", () => {
  it("[invariant] the empty PATCH leaves a stored theme exactly as it was", async () => {
    await fc.assert(
      fc.asyncProperty(validTheme, async (stored) => {
        const h = harness({ config: stored, version: 3 });
        const result = await h.service.patchTheme(AGENT_ID, {}, user);
        expect(result.config).toEqual(stored);
      }),
      RUNS,
    );
  });

  it("[fix d691dec] a field the PATCH did not send keeps its stored value, and a field it sent takes the sent value", async () => {
    await fc.assert(
      fc.asyncProperty(themeAndPatch, async ({ stored, patch }) => {
        const h = harness({ config: stored, version: 1 });
        const result = await h.service.patchTheme(
          AGENT_ID,
          asPatch(patch),
          user,
        );
        const sent = new Set(leafPaths(patch));
        for (const path of allLeafPaths(stored)) {
          expect([path, at(result.config, path)]).toEqual([
            path,
            sent.has(path) ? at(patch, path) : at(stored, path),
          ]);
        }
      }),
      RUNS,
    );
  });

  it("[invariant] applying the same PATCH twice stores the same theme as applying it once", async () => {
    await fc.assert(
      fc.asyncProperty(themeAndPatch, async ({ stored, patch }) => {
        const h = harness({ config: stored, version: 1 });
        const once = await h.service.patchTheme(AGENT_ID, asPatch(patch), user);
        const twice = await h.service.patchTheme(
          AGENT_ID,
          asPatch(patch),
          user,
        );
        expect(twice.config).toEqual(once.config);
        expect(twice.version).toBe(once.version + 1);
      }),
      RUNS,
    );
  });

  it("[invariant] a valid PATCH over a valid stored theme always stores a theme the full schema accepts unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(themeAndPatch, async ({ stored, patch }) => {
        const h = harness({ config: stored, version: 1 });
        const result = await h.service.patchTheme(
          AGENT_ID,
          asPatch(patch),
          user,
        );
        expect(widgetThemeSchema.parse(result.config)).toEqual(result.config);
      }),
      RUNS,
    );
  });

  it("[fix f2dbc62] a PATCH that touches a section the stored theme lacks, or holds in part, stores that section complete", async () => {
    const oldSection = fc.constantFrom("handover", "consent");
    await fc.assert(
      fc.asyncProperty(
        validTheme,
        oldSection,
        fc.infiniteStream(fc.boolean()),
        fc.boolean(),
        async (theme, section, keep, dropWhole) => {
          // A theme saved before the section, or some of its fields, existed.
          const stored: Json = JSON.parse(JSON.stringify(theme)) as Json;
          const full = stored[section] as Json;
          const kept: Json = {};
          for (const [k, v] of Object.entries(full)) {
            if (keep.next().value) kept[k] = v;
          }
          // consent.enabled without its link is refused; not this rule.
          if (section === "consent") kept.enabled = false;
          if (dropWhole) delete stored[section];
          else stored[section] = kept;

          const field = section === "handover" ? "buttonLabel" : "linkText";
          const h = harness({ config: stored, version: 1 });
          const result = await h.service.patchTheme(
            AGENT_ID,
            asPatch({ [section]: { [field]: "Sent" } }),
            user,
          );
          const out = (result.config as unknown as Json)[section] as Json;
          const defaults = defaultWidgetTheme[
            section as "handover" | "consent"
          ] as Json;
          // Complete: every field of the section is present...
          expect(Object.keys(out).sort()).toEqual(Object.keys(defaults).sort());
          for (const key of Object.keys(defaults)) {
            // ...the sent one as sent, a stored one as stored, the rest default.
            const expected =
              key === field
                ? "Sent"
                : !dropWhole && key in kept
                  ? kept[key]
                  : defaults[key];
            expect([key, out[key]]).toEqual([key, expected]);
          }
        },
      ),
      RUNS,
    );
  });

  it("[invariant] arrays are replaced whole: the stored starters are exactly the PATCH's starters, never a mix", async () => {
    await fc.assert(
      fc.asyncProperty(validTheme, validTheme, async (stored, other) => {
        const h = harness({ config: stored, version: 1 });
        const result = await h.service.patchTheme(
          AGENT_ID,
          asPatch({ starters: other.starters }),
          user,
        );
        expect(result.config.starters).toEqual(other.starters);
      }),
      RUNS,
    );
  });

  it("[invariant] without the branding or privacy-notice permission a PATCH never changes that section, whatever else it sends", async () => {
    await fc.assert(
      fc.asyncProperty(
        themeAndPatch,
        fc.constantFrom("branding", "consent"),
        async ({ stored, patch }, section) => {
          const h = harness({ config: stored, version: 1 });
          h.revoke(
            section === "branding"
              ? "AgentTheme:UpdateBranding"
              : "AgentTheme:UpdateConsent",
          );
          const before = JSON.stringify(stored[section as "branding"]);
          try {
            await h.service.patchTheme(AGENT_ID, asPatch(patch), user);
          } catch {
            // A refused notice change (403) is also "not changed".
          }
          const after = (h.stored()!.config as Json)[section];
          expect(JSON.stringify(after)).toBe(before);
        },
      ),
      RUNS,
    );
  });

  it("[invariant] a prototype-polluting key in a PATCH body never reaches the stored theme or Object.prototype", async () => {
    await fc.assert(
      fc.asyncProperty(
        validTheme,
        fc.constantFrom("__proto__", "constructor", "prototype"),
        async (stored, key) => {
          const h = harness({ config: stored, version: 1 });
          const body = JSON.parse(
            `{"header":{"${key}":{"polluted":true},"title":"T"},"${key}":{"polluted":true}}`,
          ) as PartialWidgetTheme;
          const result = await h.service.patchTheme(AGENT_ID, body, user);
          expect(({} as Json).polluted).toBeUndefined();
          expect(Object.prototype.hasOwnProperty.call(result.config, key)).toBe(
            false,
          );
          expect(
            Object.prototype.hasOwnProperty.call(result.config.header, key),
          ).toBe(false);
          expect(result.config.header.title).toBe("T");
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("AgentThemesService: stale saves and write order", () => {
  it("[fix 062e871] a save is stored exactly when it carries the version currently stored; otherwise 409 and the stored theme is untouched", async () => {
    await fc.assert(
      fc.asyncProperty(
        validTheme,
        validTheme,
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom("put", "patch", "reset"),
        async (stored, incoming, storedVersion, expected, how) => {
          const h = harness(
            storedVersion === 0
              ? undefined
              : { config: stored, version: storedVersion },
          );
          const before = JSON.stringify(h.stored());
          const save =
            how === "put"
              ? h.service.updateTheme(AGENT_ID, incoming, user, expected)
              : how === "patch"
                ? h.service.patchTheme(
                    AGENT_ID,
                    asPatch({ header: { title: incoming.header.title } }),
                    user,
                    expected,
                  )
                : h.service.resetTheme(AGENT_ID, user, expected);
          if (expected === storedVersion) {
            const result = await save;
            expect(result.version).toBe(storedVersion + 1);
            expect(h.stored()!.version).toBe(storedVersion + 1);
          } else {
            await expect(save).rejects.toBeInstanceOf(ConflictException);
            expect(JSON.stringify(h.stored())).toBe(before);
            expect(h.calls).not.toContain("write");
          }
        },
      ),
      RUNS,
    );
  });

  it("[fix 062e871] of any number of editors who loaded the same version, exactly the first to save wins and every later one gets 409", async () => {
    await fc.assert(
      fc.asyncProperty(
        validTheme,
        fc.array(validTheme, { minLength: 2, maxLength: 5 }),
        async (stored, edits) => {
          const h = harness({ config: stored, version: 4 });
          const outcomes: string[] = [];
          for (const edit of edits) {
            try {
              await h.service.updateTheme(AGENT_ID, edit, user, 4);
              outcomes.push("saved");
            } catch (e) {
              outcomes.push(e instanceof ConflictException ? "409" : "other");
            }
          }
          expect(outcomes).toEqual([
            "saved",
            ...edits.slice(1).map(() => "409"),
          ]);
          expect(h.stored()!.config).toEqual(edits[0]);
          expect(h.stored()!.version).toBe(5);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[fix f1375ee] every write takes the agent lock before it reads the stored theme, and reads before it writes", async () => {
    await fc.assert(
      fc.asyncProperty(
        validTheme,
        fc.constantFrom("put", "patch", "reset"),
        fc.boolean(),
        async (stored, how, exists) => {
          const h = harness(
            exists ? { config: stored, version: 2 } : undefined,
          );
          if (how === "put")
            await h.service.updateTheme(AGENT_ID, stored, user);
          else if (how === "patch")
            await h.service.patchTheme(AGENT_ID, {}, user);
          else await h.service.resetTheme(AGENT_ID, user);
          expect(h.calls).toEqual(["lock", "read", "write"]);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("[invariant] each successful write raises the version by exactly one, starting from 1 for a first save", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("put", "patch", "reset"), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.boolean(),
        async (writes, checked) => {
          const h = harness();
          let version = 0;
          for (const how of writes) {
            const expected = checked ? version : undefined;
            const result =
              how === "put"
                ? await h.service.updateTheme(
                    AGENT_ID,
                    defaultWidgetTheme,
                    user,
                    expected,
                  )
                : how === "patch"
                  ? await h.service.patchTheme(AGENT_ID, {}, user, expected)
                  : await h.service.resetTheme(AGENT_ID, user, expected);
            version += 1;
            expect(result.version).toBe(version);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
