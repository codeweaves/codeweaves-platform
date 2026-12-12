import { AccessScope } from "@prisma/client";
import * as fc from "fast-check";
import {
  analyticsCacheKey,
  cachedAnalytics,
  clearAnalyticsCache,
  CachedAnalytics,
} from "@/utils/analytics-cache";

const org = (organizationId: string | null) => ({
  accessScope: AccessScope.ORG,
  organizationId,
});
const platform = { accessScope: AccessScope.PLATFORM, organizationId: null };
const query = { startDate: "2026-11-01", endDate: "2026-11-30" };

describe("analytics cache", () => {
  beforeEach(() => {
    clearAnalyticsCache();
    process.env.ANALYTICS_CACHE_TTL_MS = "20000";
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env.ANALYTICS_CACHE_TTL_MS = "0";
    clearAnalyticsCache();
  });

  describe("key", () => {
    it("differs between organizations for the same query", () => {
      expect(analyticsCacheKey("m", query, org("a"))).not.toBe(
        analyticsCacheKey("m", query, org("b")),
      );
    });

    it("differs between an organization and the platform scope", () => {
      expect(analyticsCacheKey("m", query, org("a"))).not.toBe(
        analyticsCacheKey("m", query, platform),
      );
    });

    it("is null for an org-scoped user without an organization", () => {
      expect(analyticsCacheKey("m", query, org(null))).toBeNull();
    });

    it("ignores the order of query fields and undefined fields", () => {
      expect(
        analyticsCacheKey("m", { a: 1, b: [1, 2], c: undefined }, platform),
      ).toBe(analyticsCacheKey("m", { b: [1, 2], a: 1 }, platform));
    });

    it("[invariant] two callers share a key only with the same method, scope and query", () => {
      const scope = fc.oneof(
        fc.constant(platform),
        fc.constantFrom("org-1", "org-2", "platform").map(org),
      );
      const q = fc.record(
        {
          startDate: fc.constantFrom("2026-11-01", "2026-11-02"),
          endDate: fc.constantFrom("2026-11-30", "2026-12-01"),
          agentIds: fc.array(fc.constantFrom("a1", "a2", "a3"), {
            maxLength: 2,
          }),
          orgId: fc.constantFrom("org-1", "org-2"),
          page: fc.integer({ min: 1, max: 3 }),
        },
        { requiredKeys: ["startDate", "endDate"] },
      );
      const call = fc.tuple(fc.constantFrom("m1", "m2"), q, scope);
      fc.assert(
        fc.property(call, call, ([n1, q1, u1], [n2, q2, u2]) => {
          const same =
            n1 === n2 &&
            u1.accessScope === u2.accessScope &&
            u1.organizationId === u2.organizationId &&
            JSON.stringify(Object.entries(q1).sort()) ===
              JSON.stringify(Object.entries(q2).sort());
          expect(
            analyticsCacheKey(n1, q1, u1) === analyticsCacheKey(n2, q2, u2),
          ).toBe(same);
        }),
        { numRuns: 500 },
      );
    });
  });

  describe("reuse", () => {
    it("computes once for overlapping identical calls", async () => {
      let release!: (v: number) => void;
      const compute = jest.fn(
        () => new Promise<number>((resolve) => (release = resolve)),
      );
      const first = cachedAnalytics("k", compute);
      const second = cachedAnalytics("k", compute);
      release(7);
      await expect(Promise.all([first, second])).resolves.toEqual([7, 7]);
      expect(compute).toHaveBeenCalledTimes(1);
    });

    it("reuses a result inside the TTL and recomputes after it", async () => {
      const compute = jest
        .fn<Promise<number>, []>()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      await expect(cachedAnalytics("k", compute)).resolves.toBe(1);
      jest.advanceTimersByTime(19_999);
      await expect(cachedAnalytics("k", compute)).resolves.toBe(1);
      jest.advanceTimersByTime(2);
      await expect(cachedAnalytics("k", compute)).resolves.toBe(2);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it("never reuses a failure", async () => {
      const compute = jest
        .fn<Promise<number>, []>()
        .mockRejectedValueOnce(new Error("db down"))
        .mockResolvedValueOnce(3);
      await expect(cachedAnalytics("k", compute)).rejects.toThrow("db down");
      await expect(cachedAnalytics("k", compute)).resolves.toBe(3);
    });

    it("never caches a call without a key", async () => {
      const compute = jest.fn<Promise<number>, []>().mockResolvedValue(1);
      await cachedAnalytics(null, compute);
      await cachedAnalytics(null, compute);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it("with a TTL of 0 shares only overlapping calls", async () => {
      process.env.ANALYTICS_CACHE_TTL_MS = "0";
      const compute = jest.fn<Promise<number>, []>().mockResolvedValue(1);
      await cachedAnalytics("k", compute);
      await cachedAnalytics("k", compute);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it("stays bounded under many distinct keys", async () => {
      const compute = jest.fn<Promise<number>, []>().mockResolvedValue(1);
      for (let i = 0; i < 2000; i++) await cachedAnalytics(`k${i}`, compute);
      // The first key was evicted long ago, so it computes again.
      await cachedAnalytics("k0", compute);
      expect(compute).toHaveBeenCalledTimes(2001);
    });
  });

  describe("decorator", () => {
    class Service {
      calls = 0;

      @CachedAnalytics("read")
      async read(q: { n: number }, user: { organizationId: string | null }) {
        this.calls++;
        return `${user.organizationId}:${q.n}`;
      }
    }

    it("keeps tenants apart and keeps `this`", async () => {
      const service = new Service();
      await expect(service.read({ n: 1 }, org("a"))).resolves.toBe("a:1");
      await expect(service.read({ n: 1 }, org("b"))).resolves.toBe("b:1");
      await expect(service.read({ n: 1 }, org("a"))).resolves.toBe("a:1");
      await expect(service.read({ n: 2 }, org("a"))).resolves.toBe("a:2");
      expect(service.calls).toBe(3);
    });

    it("runs the method every time for a user with no organization", async () => {
      const service = new Service();
      await service.read({ n: 1 }, org(null));
      await service.read({ n: 1 }, org(null));
      expect(service.calls).toBe(2);
    });
  });
});
