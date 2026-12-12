import fc from "fast-check";
import { Logger } from "@nestjs/common";
import { LocalRateLimiter } from "@/common/redis/local-rate-limiter";
import { RateLimiterService } from "@/common/redis/rate-limiter.service";
import type { RedisService } from "@/common/redis/redis.service";
import type { RateLimitResult } from "@/common/redis/rate-limiter.types";

/**
 * Property tests for the sliding-window rate limiter (in-process and Redis).
 *
 * Time is always injected: LocalRateLimiter takes a clock, and the service
 * reads Date.now(), which jest fake timers pin. No test sleeps.
 */

const NUM_RUNS = 200;

/** One request: which key it hits and how far the clock moved before it. */
interface Step {
  key: string;
  advanceMs: number;
}

const scenario = fc.record({
  limit: fc.integer({ min: 1, max: 6 }),
  windowMs: fc.integer({ min: 1, max: 1_000 }),
  steps: fc.array(
    fc.record({
      key: fc.constantFrom("a", "b", "c"),
      // Mostly bursts inside a window, sometimes a jump past it.
      advanceMs: fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 0, max: 50 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 2_500 }) },
      ),
    }),
    { minLength: 1, maxLength: 60 },
  ),
});

interface Replayed {
  limiter: LocalRateLimiter;
  clock: { now: number };
  results: { step: Step; at: number; result: RateLimitResult }[];
}

function replay(limit: number, windowMs: number, steps: Step[]): Replayed {
  const clock = { now: 1_000_000 };
  const limiter = new LocalRateLimiter(20_000, 1_000, () => clock.now);
  const results = steps.map((step) => {
    clock.now += step.advanceMs;
    return {
      step,
      at: clock.now,
      result: limiter.check(step.key, limit, windowMs),
    };
  });
  return { limiter, clock, results };
}

describe("LocalRateLimiter properties", () => {
  it("[invariant] never admits more than `limit` requests for a key in any window of `windowMs`", () => {
    fc.assert(
      fc.property(scenario, ({ limit, windowMs, steps }) => {
        const { results } = replay(limit, windowMs, steps);
        for (const key of ["a", "b", "c"]) {
          const admitted = results
            .filter((r) => r.step.key === key && r.result.allowed)
            .map((r) => r.at);
          // The window is (t - windowMs, t]; the densest one ends at an admit.
          for (const end of admitted) {
            const inWindow = admitted.filter(
              (t) => t > end - windowMs && t <= end,
            ).length;
            expect(inWindow).toBeLessThanOrEqual(limit);
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] the result shape is consistent: retryAfterMs > 0 exactly when refused, remaining and retryAfterMs never negative, remaining is 0 when refused and below limit when allowed", () => {
    fc.assert(
      fc.property(scenario, ({ limit, windowMs, steps }) => {
        for (const { result } of replay(limit, windowMs, steps).results) {
          expect(result.retryAfterMs).toBeGreaterThanOrEqual(0);
          expect(result.remaining).toBeGreaterThanOrEqual(0);
          expect(result.retryAfterMs > 0).toBe(!result.allowed);
          expect(result.retryAfterMs).toBeLessThanOrEqual(windowMs);
          expect(result.resetMs).toBe(windowMs);
          if (result.allowed) {
            expect(result.remaining).toBeLessThan(limit);
          } else {
            expect(result.remaining).toBe(0);
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a key's first request, and any request after a full quiet window, is allowed with limit - 1 remaining", () => {
    fc.assert(
      fc.property(scenario, ({ limit, windowMs, steps }) => {
        const { limiter, clock } = replay(limit, windowMs, steps);
        clock.now += windowMs;
        for (const key of ["a", "b", "c", "never-seen"]) {
          expect(limiter.check(key, limit, windowMs)).toEqual({
            allowed: true,
            remaining: limit - 1,
            retryAfterMs: 0,
            resetMs: windowMs,
          });
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] keys are independent: another key's traffic never changes a key's answers", () => {
    fc.assert(
      fc.property(scenario, ({ limit, windowMs, steps }) => {
        const mixed = replay(limit, windowMs, steps)
          .results.filter((r) => r.step.key === "a")
          .map((r) => r.result);
        // Same clock readings for "a", with every other key's request removed.
        const clock = { now: 1_000_000 };
        const alone = new LocalRateLimiter(20_000, 1_000, () => clock.now);
        const solo: RateLimitResult[] = [];
        for (const step of steps) {
          clock.now += step.advanceMs;
          if (step.key === "a") solo.push(alone.check("a", limit, windowMs));
        }
        expect(mixed).toEqual(solo);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 6b31f58] waiting exactly the reported retryAfterMs gets the next request through, and one millisecond less does not", () => {
    fc.assert(
      fc.property(scenario, ({ limit, windowMs, steps }) => {
        const last = replay(limit, windowMs, steps).results.at(-1)!;
        fc.pre(!last.result.allowed);
        const wait = last.result.retryAfterMs;

        const onTime = replay(limit, windowMs, steps);
        onTime.clock.now += wait;
        expect(
          onTime.limiter.check(last.step.key, limit, windowMs).allowed,
        ).toBe(true);

        const early = replay(limit, windowMs, steps);
        early.clock.now += wait - 1;
        expect(
          early.limiter.check(last.step.key, limit, windowMs).allowed,
        ).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] memory is bounded: the number of tracked keys never exceeds maxKeys, whatever the traffic", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 10 }),
        fc.array(
          fc.record({
            key: fc.integer({ min: 0, max: 30 }).map(String),
            advanceMs: fc.integer({ min: 0, max: 300 }),
          }),
          { maxLength: 120 },
        ),
        (maxKeys, sweepEvery, steps) => {
          const clock = { now: 0 };
          const limiter = new LocalRateLimiter(
            maxKeys,
            sweepEvery,
            () => clock.now,
          );
          for (const step of steps) {
            clock.now += step.advanceMs;
            limiter.check(step.key, 3, 100);
            expect(limiter.size).toBeLessThanOrEqual(maxKeys);
            expect(limiter.size).toBeGreaterThanOrEqual(1);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] eviction and sweeping only ever loosen: a tiny key cap never refuses a request the unbounded limiter allows", () => {
    fc.assert(
      fc.property(
        scenario,
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 5 }),
        ({ limit, windowMs, steps }, maxKeys, sweepEvery) => {
          const reference = replay(limit, windowMs, steps).results;
          const clock = { now: 1_000_000 };
          const capped = new LocalRateLimiter(
            maxKeys,
            sweepEvery,
            () => clock.now,
          );
          steps.forEach((step, i) => {
            clock.now += step.advanceMs;
            const result = capped.check(step.key, limit, windowMs);
            if (reference[i]!.result.allowed) expect(result.allowed).toBe(true);
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

/**
 * A Redis sorted set that follows the documented semantics of the five
 * commands the limiter pipelines: ZREMRANGEBYSCORE (inclusive bounds), ZADD,
 * ZCARD, EXPIRE, and ZRANGE with negative indexes and WITHSCORES. Members with
 * equal scores sort lexicographically, as in Redis.
 */
class FakeRedis {
  readonly sets = new Map<string, { score: number; member: string }[]>();
  /** "ok" | "throw" | "null" | "zcard-error", read at exec time. */
  mode: "ok" | "throw" | "null" | "zcard-error" = "ok";

  pipeline() {
    const ops: (() => [Error | null, unknown])[] = [];
    const sorted = (key: string) =>
      [...(this.sets.get(key) ?? [])].sort(
        (x, y) => x.score - y.score || (x.member < y.member ? -1 : 1),
      );
    const p = {
      zremrangebyscore: (key: string, min: number, max: number) => {
        ops.push(() => {
          const before = this.sets.get(key) ?? [];
          const kept = before.filter((e) => e.score < min || e.score > max);
          this.sets.set(key, kept);
          return [null, before.length - kept.length];
        });
        return p;
      },
      zadd: (key: string, score: number, member: string) => {
        ops.push(() => {
          const set = this.sets.get(key) ?? [];
          set.push({ score, member });
          this.sets.set(key, set);
          return [null, 1];
        });
        return p;
      },
      zcard: (key: string) => {
        ops.push(() =>
          this.mode === "zcard-error"
            ? [new Error("WRONGTYPE"), null]
            : [null, (this.sets.get(key) ?? []).length],
        );
        return p;
      },
      expire: () => {
        ops.push(() => [null, 1]);
        return p;
      },
      zrange: (key: string, start: number, stop: number) => {
        ops.push(() => {
          const all = sorted(key);
          const at = (i: number) => (i < 0 ? all.length + i : i);
          const from = Math.max(0, at(start));
          const to = Math.min(all.length - 1, at(stop));
          const out: string[] = [];
          for (let i = from; i <= to; i++)
            out.push(all[i]!.member, String(all[i]!.score));
          return [null, out];
        });
        return p;
      },
      exec: async () => {
        if (this.mode === "throw") throw new Error("Stream isn't writeable");
        if (this.mode === "null") return null;
        return ops.map((op) => op());
      },
    };
    return p;
  }
}

describe("RateLimiterService properties", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    Logger.overrideLogger(false);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const serviceOn = (redis: FakeRedis) =>
    new RateLimiterService(redis as unknown as RedisService);

  it("[invariant] the Redis limiter and the in-process limiter give the same answer for every request of any traffic pattern", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ limit, windowMs, steps }) => {
        let now = 1_700_000_000_000;
        jest.setSystemTime(now);
        const service = serviceOn(new FakeRedis());
        const local = new LocalRateLimiter(20_000, 1_000, () => Date.now());
        for (const step of steps) {
          now += step.advanceMs;
          jest.setSystemTime(now);
          const viaRedis = await service.checkRateLimit(
            step.key,
            limit,
            windowMs,
          );
          expect(viaRedis).toEqual(local.check(step.key, limit, windowMs));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 6b31f58] Redis path: waiting exactly the reported retryAfterMs gets the next request through, and one millisecond less does not", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ limit, windowMs, steps }) => {
        const run = async (extraWait: (retryAfterMs: number) => number) => {
          let now = 1_700_000_000_000;
          jest.setSystemTime(now);
          const service = serviceOn(new FakeRedis());
          let last: RateLimitResult | undefined;
          for (const step of steps) {
            now += step.advanceMs;
            jest.setSystemTime(now);
            last = await service.checkRateLimit(step.key, limit, windowMs);
          }
          if (!last || last.allowed) return null;
          jest.setSystemTime(now + extraWait(last.retryAfterMs));
          return service.checkRateLimit(steps.at(-1)!.key, limit, windowMs);
        };
        const onTime = await run((r) => r);
        fc.pre(onTime !== null);
        expect(onTime!.allowed).toBe(true);
        expect((await run((r) => r - 1))!.allowed).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 9b2c597] with Redis failing in any way, every request is still limited exactly as the in-process limiter would", async () => {
    await fc.assert(
      fc.asyncProperty(
        scenario,
        fc.constantFrom(
          "throw" as const,
          "null" as const,
          "zcard-error" as const,
        ),
        async ({ limit, windowMs, steps }, failure) => {
          let now = 1_700_000_000_000;
          jest.setSystemTime(now);
          const redis = new FakeRedis();
          redis.mode = failure;
          const service = serviceOn(redis);
          const local = new LocalRateLimiter(20_000, 1_000, () => Date.now());
          for (const step of steps) {
            now += step.advanceMs;
            jest.setSystemTime(now);
            expect(
              await service.checkRateLimit(step.key, limit, windowMs),
            ).toEqual(local.check(step.key, limit, windowMs));
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[fix 9b2c597] with Redis flapping, a key is never admitted more than 2 x limit times in a window (one allowance per store), never unbounded", async () => {
    await fc.assert(
      fc.asyncProperty(
        scenario,
        fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }),
        async ({ limit, windowMs, steps }, outages) => {
          let now = 1_700_000_000_000;
          jest.setSystemTime(now);
          const redis = new FakeRedis();
          const service = serviceOn(redis);
          const admitted = new Map<string, number[]>();
          for (const [i, step] of steps.entries()) {
            now += step.advanceMs;
            jest.setSystemTime(now);
            redis.mode = outages[i] ? "throw" : "ok";
            const result = await service.checkRateLimit(
              step.key,
              limit,
              windowMs,
            );
            if (result.allowed) {
              const times = admitted.get(step.key) ?? [];
              times.push(now);
              admitted.set(step.key, times);
            }
          }
          for (const times of admitted.values()) {
            for (const end of times) {
              const inWindow = times.filter(
                (t) => t > end - windowMs && t <= end,
              ).length;
              expect(inWindow).toBeLessThanOrEqual(2 * limit);
            }
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
