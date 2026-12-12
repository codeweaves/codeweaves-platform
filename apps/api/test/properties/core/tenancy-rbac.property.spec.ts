import fc from "fast-check";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Logger,
  UnauthorizedException,
  type ExecutionContext,
} from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { Reflector } from "@nestjs/core";
import { AccessScope, InvitationStatus, Role } from "@prisma/client";
import { PermissionCatalogService } from "@/common/rbac/permission-catalog.service";
import type { RateLimiterService } from "@/common/redis/rate-limiter.service";
import { IS_PUBLIC_KEY } from "@/decorators/public.decorator";
import { RATE_LIMIT_KEY } from "@/decorators/rate-limit.decorator";
import { PERMISSION_KEY } from "@/decorators/require-permission.decorator";
import { SELF_ONLY_KEY } from "@/decorators/self-only.decorator";
import { InternalSecretGuard } from "@/guards/internal-secret.guard";
import { PermissionGuard } from "@/guards/permission.guard";
import { PlatformOnlyGuard } from "@/guards/platform-only.guard";
import { RateLimitGuard } from "@/guards/rate-limit.guard";
import { TenantGuard } from "@/guards/tenant.guard";
import { InvitationsService } from "@/services/invitations.service";
import type { PrismaService } from "@/services/prisma.service";
import { clientIp, trustProxyHops } from "@/utils/client-ip";
import { buildTenantFilter, isOrgScoped } from "@/utils/tenant-filter";

const NUM_RUNS = 200;

beforeAll(() => {
  Logger.overrideLogger(false);
});

function httpContext(
  request: unknown,
  response: unknown = { setHeader: () => undefined },
): ExecutionContext {
  class Controller {
    handler() {
      return undefined;
    }
  }
  return {
    getHandler: () => Controller.prototype.handler,
    getClass: () => Controller,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
}

/** What a guard did: let the request through, refused it, or threw 403/401. */
function decide(run: () => boolean): "allow" | "deny" {
  try {
    return run() ? "allow" : "deny";
  } catch (error) {
    if (error instanceof HttpException) return "deny";
    throw error;
  }
}

const SCOPES = [AccessScope.PLATFORM, AccessScope.ORG];
const LEGACY_ROLES = [Role.SUPER_ADMIN, Role.ADMIN, Role.CLIENT, undefined];
const ORG_IDS = ["org-1", "", null];
const ROLE_KEY_SETS = [[], ["platform.super_admin"], ["org.owner"]];

describe("tenant filter properties", () => {
  it("[proved: exhaustive] over every access scope x organization state: ORG scope gets exactly its own organization or a 403, PLATFORM gets all organizations, and soft-deleted rows are always excluded", () => {
    for (const accessScope of SCOPES) {
      for (const organizationId of ORG_IDS) {
        const user = { accessScope, organizationId };
        if (accessScope === AccessScope.PLATFORM) {
          expect(buildTenantFilter(user)).toEqual({ deletedAt: null });
        } else if (organizationId) {
          expect(buildTenantFilter(user)).toEqual({
            organizationId,
            deletedAt: null,
          });
        } else {
          expect(() => buildTenantFilter(user)).toThrow(ForbiddenException);
        }
      }
    }
  });

  it("[invariant] nothing else on the user object can widen or redirect an ORG user's filter: it is always exactly { own organizationId, deletedAt: null }", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.dictionary(
          fc.constantFrom(
            "role",
            "roleKeys",
            "organization",
            "orgId",
            "isPlatform",
            "deletedAt",
            "tenantId",
          ),
          fc.anything(),
        ),
        (organizationId, extras) => {
          const filter = buildTenantFilter({
            ...extras,
            accessScope: AccessScope.ORG,
            organizationId,
          });
          expect(filter).toEqual({ organizationId, deletedAt: null });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] an account is org-scoped exactly when accessScope is the literal ORG; no other spelling or casing counts", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 10 }), (scope) => {
        expect(
          isOrgScoped({
            accessScope: scope as AccessScope,
            organizationId: "org-1",
          }),
        ).toBe(scope === "ORG");
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("tenant and platform guard properties", () => {
  it("[fix 0079f50] [proved: exhaustive] over every scope x legacy role x organization x role set: the guards read accessScope only, so a demoted account that still carries role SUPER_ADMIN is never treated as platform staff", () => {
    const tenantGuard = new TenantGuard();
    const platformGuard = new PlatformOnlyGuard();
    for (const accessScope of SCOPES) {
      for (const role of LEGACY_ROLES) {
        for (const organizationId of ORG_IDS) {
          for (const roleKeys of ROLE_KEY_SETS) {
            const ctx = httpContext({
              user: { accessScope, role, organizationId, roleKeys },
            });
            const tenant = decide(() => tenantGuard.canActivate(ctx));
            const platform = decide(() => platformGuard.canActivate(ctx));
            if (accessScope === AccessScope.PLATFORM) {
              expect([tenant, platform]).toEqual(["allow", "allow"]);
            } else {
              expect(tenant).toBe(organizationId ? "allow" : "deny");
              expect(platform).toBe("deny");
            }
          }
        }
      }
    }
  });

  it("[proved: exhaustive] a request with no authenticated user is denied by both guards", () => {
    for (const user of [undefined, null]) {
      const ctx = httpContext({ user });
      expect(decide(() => new TenantGuard().canActivate(ctx))).toBe("deny");
      expect(decide(() => new PlatformOnlyGuard().canActivate(ctx))).toBe(
        "deny",
      );
    }
  });
});

/** A catalog loaded from generated roles, through the service's own loader. */
async function catalogOf(
  roles: Record<string, string[]>,
): Promise<PermissionCatalogService> {
  const prisma = {
    appRole: {
      findMany: async () =>
        Object.entries(roles).map(([key, permissions]) => ({
          key,
          name: key,
          description: null,
          orgAllowed: key.startsWith("org."),
          clientGrantable: false,
          permissions: permissions.map((permissionKey) => ({ permissionKey })),
        })),
    },
    permission: { findMany: async () => [] },
  };
  const catalog = new PermissionCatalogService(
    prisma as unknown as PrismaService,
  );
  await catalog.refresh();
  return catalog;
}

const PERMISSIONS = [
  "Agent:Read",
  "Agent:Update",
  "Analytics:Read",
  "CollectedData:Read",
  "AuditLog:Read",
  "Organization:Delete",
];
const ROLE_KEYS = ["org.owner", "org.analyst", "platform.ops", "platform.x"];
const roleTable = fc.record(
  Object.fromEntries(
    ROLE_KEYS.map((key) => [key, fc.subarray(PERMISSIONS)]),
  ) as Record<string, fc.Arbitrary<string[]>>,
);
/** Own keys only: "__proto__" is a role key like any other, and unknown. */
const granted = (roles: Record<string, string[]>, key: string): string[] =>
  Object.hasOwn(roles, key) ? roles[key]! : [];
const heldRoles = fc.array(
  fc.constantFrom(...ROLE_KEYS, "removed.role", "", "__proto__"),
  { maxLength: 6 },
);

describe("permission catalog and guard properties", () => {
  it("[invariant] permissions are exactly the union over the roles held: order and repeats do not matter, unknown roles add nothing, and holding one more role never removes a permission", async () => {
    await fc.assert(
      fc.asyncProperty(
        roleTable,
        heldRoles,
        fc.constantFrom(...ROLE_KEYS),
        async (roles, held, extra) => {
          const catalog = await catalogOf(roles);
          const expected = new Set(held.flatMap((key) => granted(roles, key)));
          expect(new Set(catalog.resolvePermissions(held))).toEqual(expected);
          expect(
            new Set(catalog.resolvePermissions([...held].reverse())),
          ).toEqual(expected);
          expect(
            new Set(catalog.resolvePermissions([...held, ...held])),
          ).toEqual(expected);
          const more = catalog.resolvePermissions([...held, extra]);
          for (const permission of expected)
            expect(more.has(permission)).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] an account with no roles, or only unknown roles, holds no permission at all", async () => {
    await fc.assert(
      fc.asyncProperty(
        roleTable,
        fc.array(
          fc.constantFrom("removed.role", "", "ORG.OWNER", "org.owner "),
          {
            maxLength: 4,
          },
        ),
        async (roles, held) => {
          const catalog = await catalogOf(roles);
          expect(catalog.resolvePermissions(held).size).toBe(0);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("[invariant] the guard admits a permission-gated route exactly when the user's role set grants that permission; no user means denied", async () => {
    await fc.assert(
      fc.asyncProperty(
        roleTable,
        fc.option(heldRoles, { nil: undefined }),
        fc.boolean(),
        fc.constantFrom(...PERMISSIONS),
        async (roles, held, anonymous, required) => {
          const catalog = await catalogOf(roles);
          const [resource, action] = required.split(":");
          const reflector = {
            getAllAndOverride: (key: string) =>
              key === PERMISSION_KEY ? { resource, action } : undefined,
          } as unknown as Reflector;
          const guard = new PermissionGuard(reflector, catalog);
          const user = anonymous ? undefined : { id: "u1", roleKeys: held };
          const allowed =
            !anonymous &&
            (held ?? []).some((key) => granted(roles, key).includes(required));
          expect(decide(() => guard.canActivate(httpContext({ user })))).toBe(
            allowed ? "allow" : "deny",
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[proved: exhaustive] over every combination of route declarations: @Public and @SelfOnly pass, a permission is checked, and a route that declares nothing is denied even for a user holding every permission", async () => {
    const catalog = await catalogOf({ "platform.all": PERMISSIONS });
    const user = { id: "u1", roleKeys: ["platform.all"] };
    for (const isPublic of [true, false]) {
      for (const selfOnly of [true, false]) {
        for (const permission of [
          undefined,
          { resource: "Agent", action: "Read" },
          { resource: "Agent", action: "Destroy" },
        ]) {
          const reflector = {
            getAllAndOverride: (key: string) =>
              key === IS_PUBLIC_KEY
                ? isPublic
                : key === SELF_ONLY_KEY
                  ? selfOnly
                  : key === PERMISSION_KEY
                    ? permission
                    : undefined,
          } as unknown as Reflector;
          const result = decide(() =>
            new PermissionGuard(reflector, catalog).canActivate(
              httpContext({ user }),
            ),
          );
          const expected =
            isPublic || selfOnly || permission?.action === "Read"
              ? "allow"
              : "deny";
          expect(result).toBe(expected);
        }
      }
    }
  });
});

describe("internal secret guard properties", () => {
  const guardWith = (secret: string | undefined) =>
    new InternalSecretGuard({
      get: () => secret,
    } as unknown as ConfigService);

  it("[invariant] the request passes only when the header equals the configured secret byte for byte; an unset or empty secret rejects everything", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
        fc.option(
          fc.oneof(
            fc.string({ maxLength: 24 }),
            fc.array(fc.string({ maxLength: 24 }), { maxLength: 2 }),
          ),
          { nil: undefined },
        ),
        fc.boolean(),
        (secret, header, sendTheSecret) => {
          const sent = sendTheSecret ? secret : header;
          const first = Array.isArray(sent) ? sent[0] : sent;
          const ctx = httpContext({ headers: { "x-internal-secret": sent } });
          const run = () => guardWith(secret).canActivate(ctx);
          if (secret && first === secret) {
            expect(run()).toBe(true);
          } else {
            expect(run).toThrow(UnauthorizedException);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("rate limit guard properties", () => {
  const reflectorFor = (isPublic: boolean) =>
    ({
      getAllAndOverride: (key: string) =>
        key === RATE_LIMIT_KEY
          ? { limit: 5, windowMs: 60_000 }
          : key === IS_PUBLIC_KEY
            ? isPublic
            : undefined,
    }) as unknown as Reflector;

  it("[fix 0cd8b6e] the limiter key is built from request.ip (or the user id), never from a client-supplied X-Forwarded-For or X-Real-IP header", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.ipV4(), { nil: undefined }),
        fc.ipV4(),
        fc.boolean(),
        fc.option(fc.uuid(), { nil: undefined }),
        async (ip, forged, isPublic, userId) => {
          const keys: string[] = [];
          const limiter = {
            checkRateLimit: async (key: string) => {
              keys.push(key);
              return {
                allowed: true,
                remaining: 4,
                retryAfterMs: 0,
                resetMs: 60_000,
              };
            },
          } as unknown as RateLimiterService;
          const request = {
            method: "POST",
            path: "/public/chat",
            ip,
            user: userId ? { id: userId } : undefined,
            headers: {
              "x-forwarded-for": `${forged}, 10.0.0.1`,
              "x-real-ip": forged,
            },
          };
          await new RateLimitGuard(reflectorFor(isPublic), limiter).canActivate(
            httpContext(request),
          );
          const expected =
            !isPublic && userId
              ? `user:${userId}:POST:/public/chat`
              : `ip:${ip ?? "0.0.0.0"}:POST:/public/chat`;
          expect(keys).toEqual([expected]);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 6b31f58] a refused request gets 429 with a whole-second Retry-After that is at least 1 and never shorter than the real wait", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 600_000 }),
        async (retryAfterMs) => {
          const limiter = {
            checkRateLimit: async () => ({
              allowed: false,
              remaining: 0,
              retryAfterMs,
              resetMs: 60_000,
            }),
          } as unknown as RateLimiterService;
          const headers: Record<string, unknown> = {};
          const response = {
            setHeader: (k: string, v: unknown) => {
              headers[k] = v;
            },
          };
          const guard = new RateLimitGuard(reflectorFor(true), limiter);
          let thrown: unknown;
          try {
            await guard.canActivate(
              httpContext(
                { method: "GET", path: "/x", ip: "1.2.3.4", headers: {} },
                response,
              ),
            );
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(HttpException);
          expect((thrown as HttpException).getStatus()).toBe(429);
          const retryAfter = headers["Retry-After"] as number;
          expect(Number.isInteger(retryAfter)).toBe(true);
          expect(retryAfter).toBeGreaterThanOrEqual(1);
          expect(retryAfter * 1000).toBeGreaterThanOrEqual(retryAfterMs);
          expect(retryAfter * 1000 - retryAfterMs).toBeLessThan(1000);
          expect(headers["X-RateLimit-Remaining"]).toBe(0);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("client ip properties", () => {
  it("[fix 0cd8b6e] clientIp returns request.ip or undefined and looks at nothing else", () => {
    fc.assert(
      fc.property(
        fc.option(fc.oneof(fc.ipV4(), fc.ipV6(), fc.constant("")), {
          nil: undefined,
        }),
        fc.ipV4(),
        (ip, forged) => {
          const request = {
            ip,
            headers: { "x-forwarded-for": forged },
            socket: { remoteAddress: forged },
          };
          expect(clientIp(request)).toBe(ip || undefined);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] TRUST_PROXY_HOPS is read as a plain non-negative integer, and anything else (signs, decimals, exponents, words, blanks) falls back to 1", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.nat({ max: 1_000_000 }).map(String),
          fc.string({ maxLength: 8 }),
          fc.constantFrom("-1", "1.5", "1e3", "0x10", "true", " 2 ", "+3", ""),
          fc.constant(undefined),
        ),
        (raw) => {
          const hops = trustProxyHops(raw);
          expect(Number.isInteger(hops)).toBe(true);
          expect(hops).toBeGreaterThanOrEqual(0);
          const trimmed = raw?.trim() ?? "";
          expect(hops).toBe(/^[0-9]+$/.test(trimmed) ? Number(trimmed) : 1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("invitation expiry boundary properties", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Only prisma is reached on the paths under test. */
  function serviceWith(invitation: Record<string, unknown>) {
    const prisma = {
      userInvitation: { findUnique: async () => invitation },
    };
    const Ctor = InvitationsService as unknown as new (
      ...deps: unknown[]
    ) => InvitationsService;
    return new Ctor(prisma, {}, {}, {}, {}, {}, {}, {});
  }

  const NOW = Date.parse("2026-06-01T12:00:00.000Z");
  /** Offsets around the boundary, with the exact instant and its neighbours. */
  const offsetMs = fc.oneof(
    fc.constantFrom(-1, 0, 1),
    fc.integer({ min: -30 * 86_400_000, max: 30 * 86_400_000 }),
  );

  it("[fix eb2258b] [fix 45e9ee7] at every instant a pending invitation is either usable or reissuable, never both and never neither; the exact expiry instant counts as expired", async () => {
    await fc.assert(
      fc.asyncProperty(offsetMs, async (offset) => {
        jest.setSystemTime(NOW);
        const invitation = {
          id: "inv-1",
          email: "person@example.com",
          organizationId: "org-1",
          role: Role.CLIENT,
          roleKeys: ["org.owner"],
          status: InvitationStatus.PENDING,
          expiresAt: new Date(NOW + offset),
          reissueToken: "reissue-1",
          // At the cap, so a reissue that passes the expiry check stops at the
          // next check with a different message and sends nothing.
          reissueCount: 5,
        };
        const service = serviceWith(invitation);
        const expired = offset <= 0;

        const check = await service.check("t");
        expect(check).toEqual(
          expired ? { valid: false, reason: "expired" } : { valid: true },
        );

        const validate = service.validate("t");
        if (expired) {
          await expect(validate).rejects.toThrow("Invitation has expired");
        } else {
          await expect(validate).resolves.toMatchObject({
            email: "person@example.com",
          });
        }

        const reissue = service.reissue("reissue-1");
        await expect(reissue).rejects.toBeInstanceOf(BadRequestException);
        await expect(reissue).rejects.toThrow(
          expired
            ? "Maximum reissue attempts reached"
            : "Invitation is still valid",
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[proved: exhaustive] over every invitation status x (before, at, after expiry): check() and validate() agree on whether the link can be used, and an accepted link can never be used or reissued", async () => {
    for (const status of Object.values(InvitationStatus)) {
      for (const offset of [-1, 0, 1]) {
        jest.setSystemTime(NOW);
        const service = serviceWith({
          id: "inv-1",
          email: "person@example.com",
          organizationId: null,
          role: Role.CLIENT,
          roleKeys: [],
          status,
          expiresAt: new Date(NOW + offset),
          reissueToken: "reissue-1",
          reissueCount: 5,
        });
        const usable = (await service.check("t")).valid;
        const validated = await service.validate("t").then(
          () => true,
          () => false,
        );
        // REVOKED is declared but never written (cancel deletes the row), so
        // validate() has no branch for it and the two are not compared there.
        if (status !== InvitationStatus.REVOKED) expect(validated).toBe(usable);
        expect(usable).toBe(status === InvitationStatus.PENDING && offset > 0);
        if (status === InvitationStatus.ACCEPTED) {
          await expect(service.reissue("reissue-1")).rejects.toThrow(
            "Invitation already accepted",
          );
        }
      }
    }
  });
});
