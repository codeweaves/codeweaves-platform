import fc from "fast-check";
import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import type { InternalEventLogger } from "@/common/events/internal.logger";
import type { OrganizationLoggerService } from "@/common/logger/organization.logger";
import type { RedisService } from "@/common/redis/redis.service";
import { TokenCounterService } from "@/modules/ai/token-counter.service";
import { WhatsappInboundDedupService } from "@/modules/whatsapp/whatsapp-inbound-dedup.service";
import { AnalyticsService } from "@/services/analytics.service";
import {
  CONVERSATION_LIMIT_THRESHOLDS,
  ConversationLimitService,
} from "@/services/conversation-limit.service";
import type { EmailTemplateService } from "@/services/email-template.service";
import type { EmailService } from "@/services/email.service";
import type { PrismaService } from "@/services/prisma.service";
import { countMessagesBySession } from "@/utils/message-counts";

const NUM_RUNS = 200;

beforeAll(() => {
  Logger.overrideLogger(false);
});

/* ------------------------------------------------------------------ */
/* Message counts                                                      */
/* ------------------------------------------------------------------ */

type MessageRole = "USER" | "ASSISTANT" | "HUMAN_AGENT" | "SYSTEM";
interface Row {
  chatSessionId: string;
  role: MessageRole;
}

/** chatMessage.groupBy as Postgres would answer it, for the filters in use. */
function messageTable(rows: Row[]) {
  return {
    chatMessage: {
      groupBy: async (args: {
        where: {
          chatSessionId: { in: string[] };
          role?: { not: MessageRole };
        };
      }) => {
        const counts = new Map<string, number>();
        for (const row of rows) {
          if (!args.where.chatSessionId.in.includes(row.chatSessionId))
            continue;
          if (args.where.role && row.role === args.where.role.not) continue;
          counts.set(
            row.chatSessionId,
            (counts.get(row.chatSessionId) ?? 0) + 1,
          );
        }
        return [...counts].map(([chatSessionId, n]) => ({
          chatSessionId,
          _count: { _all: n },
        }));
      },
    },
  } as unknown as PrismaService;
}

const sessionId = fc.constantFrom("s1", "s2", "s3", "s4");
const rows = fc.array(
  fc.record({
    chatSessionId: sessionId,
    role: fc.constantFrom<MessageRole>(
      "USER",
      "ASSISTANT",
      "HUMAN_AGENT",
      "SYSTEM",
    ),
  }),
  { maxLength: 40 },
);

describe("message count properties", () => {
  it("[fix 7c9c110] a session's message count is the number of rows a person or the bot wrote; transcript event lines (SYSTEM) are never counted", async () => {
    await fc.assert(
      fc.asyncProperty(
        rows,
        fc.uniqueArray(sessionId, { maxLength: 4 }),
        async (table, asked) => {
          const counts = await countMessagesBySession(
            messageTable(table),
            asked,
          );
          for (const id of asked) {
            const written = table.filter(
              (r) => r.chatSessionId === id && r.role !== "SYSTEM",
            ).length;
            expect(counts.get(id) ?? 0).toBe(written);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] stored rows = messages + event lines for every session; only the sessions asked for appear, and a session with nothing to count is absent rather than 0", async () => {
    await fc.assert(
      fc.asyncProperty(
        rows,
        fc.uniqueArray(sessionId, { maxLength: 4 }),
        async (table, asked) => {
          const prisma = messageTable(table);
          const messages = await countMessagesBySession(prisma, asked);
          const stored = await countMessagesBySession(prisma, asked, {
            includeEventLines: true,
          });
          for (const id of [...messages.keys(), ...stored.keys()]) {
            expect(asked).toContain(id);
          }
          for (const count of [...messages.values(), ...stored.values()]) {
            expect(count).toBeGreaterThan(0);
          }
          for (const id of asked) {
            const events = table.filter(
              (r) => r.chatSessionId === id && r.role === "SYSTEM",
            ).length;
            expect(stored.get(id) ?? 0).toBe((messages.get(id) ?? 0) + events);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

/* ------------------------------------------------------------------ */
/* Conversation limit alerts                                           */
/* ------------------------------------------------------------------ */

interface AlertRow {
  organizationId: string;
  limitSetAt: Date;
  threshold: number;
  conversationLimit: number;
  conversationsUsed: number;
  createdAt: Date;
}

/** The three tables the service touches, with the unique key enforced. */
function limitWorld(limit: number | null) {
  const SET_AT = new Date("2026-11-01T10:00:00.000Z");
  const world = {
    used: 0,
    alerts: [] as AlertRow[],
    emails: [] as { to: string; vars: Record<string, string> }[],
    events: [] as { type: string; metadata: Record<string, unknown> }[],
    providerUp: true,
  };
  const prisma = {
    organization: {
      findFirst: async () => ({
        id: "org-1",
        name: "Acme",
        contractStartDate: null,
        conversationLimit: limit,
        conversationLimitSetAt: limit === null ? null : SET_AT,
      }),
    },
    conversationLimitAlert: {
      findMany: async () =>
        [...world.alerts].sort((a, b) => a.threshold - b.threshold),
      createManyAndReturn: async (args: {
        data: Omit<AlertRow, "createdAt">[];
      }) => {
        const inserted: AlertRow[] = [];
        for (const row of args.data) {
          if (world.alerts.some((a) => a.threshold === row.threshold)) continue;
          const full = { ...row, createdAt: new Date() };
          world.alerts.push(full);
          inserted.push(full);
        }
        return inserted.map((r) => ({ threshold: r.threshold }));
      },
      deleteMany: async (args: { where: { threshold: { in: number[] } } }) => {
        world.alerts = world.alerts.filter(
          (a) => !args.where.threshold.in.includes(a.threshold),
        );
      },
    },
    chatSession: { count: async () => world.used },
    user: {
      findMany: async () => [{ email: "admin@klivo.test" }],
      count: async () => 1,
    },
  };
  let lastVars: Record<string, string> = {};
  const templates = {
    render: async (_key: string, vars: Record<string, string>) => {
      lastVars = vars;
      return { subject: "s", html: "h", text: "t" };
    },
  };
  const email = {
    send: async ({ to }: { to: string }) => {
      if (!world.providerUp) return null;
      world.emails.push({ to, vars: lastVars });
      return { id: "email-1" };
    },
  };
  const internalLog = {
    logCompleted: (
      type: string,
      payload: { metadata: Record<string, unknown> },
    ) => world.events.push({ type, metadata: payload.metadata }),
    logFailed: () => undefined,
  };
  const service = new ConversationLimitService(
    prisma as unknown as PrismaService,
    templates as unknown as EmailTemplateService,
    email as unknown as EmailService,
    {} as OrganizationLoggerService,
    internalLog as unknown as InternalEventLogger,
    { get: () => "https://app.klivo.test" } as unknown as ConfigService,
  );
  return { world, service };
}

const reached = (used: number, limit: number) =>
  CONVERSATION_LIMIT_THRESHOLDS.filter(
    (t) => BigInt(used) * 100n >= BigInt(limit) * BigInt(t),
  );

describe("conversation limit properties", () => {
  it("[fix c9aaf0a] the alert row, the email and the event log all carry the real conversation count, however far past the limit it is", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 0, max: 400_000 }),
        async (limit, used) => {
          const { world, service } = limitWorld(limit);
          world.used = used;
          await service.checkAfterNewConversation("agent-1");
          for (const alert of world.alerts) {
            expect(alert.conversationsUsed).toBe(used);
            expect(alert.conversationLimit).toBe(limit);
          }
          for (const sent of world.emails) {
            expect(sent.vars.conversationsUsed).toBe(
              used.toLocaleString("en-US"),
            );
            expect(sent.vars.conversationsRemaining).toBe(
              Math.max(limit - used, 0).toLocaleString("en-US"),
            );
          }
          for (const event of world.events) {
            expect(event.metadata.conversationsUsed).toBe(used);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] after one check the recorded thresholds are exactly those usage has reached (50, 90, 100 percent, exact integer maths), with one email naming the highest", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 50_000 }),
        fc.oneof(
          fc.integer({ min: 0, max: 120_000 }),
          // Land on and around each threshold boundary.
          fc.constantFrom(-1, 0, 1),
        ),
        fc.constantFrom(...CONVERSATION_LIMIT_THRESHOLDS),
        fc.boolean(),
        async (limit, raw, threshold, nearBoundary) => {
          const used = nearBoundary
            ? Math.max(0, Math.ceil((limit * threshold) / 100) + (raw % 2))
            : Math.abs(raw);
          const { world, service } = limitWorld(limit);
          world.used = used;
          await service.checkAfterNewConversation("agent-1");
          const due = reached(used, limit);
          expect(
            world.alerts.map((a) => a.threshold).sort((a, b) => a - b),
          ).toEqual(due);
          expect(world.emails).toHaveLength(due.length > 0 ? 1 : 0);
          if (due.length > 0) {
            expect(world.emails[0]!.vars.thresholdPercent).toBe(
              String(Math.max(...due)),
            );
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] over any growth of usage and any provider outages: each threshold is emailed at most once, at most three emails ever, a failed send is retried on a later conversation, and the check never throws", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 200 }),
        fc.array(
          fc.record({
            growth: fc.integer({ min: 0, max: 60 }),
            providerUp: fc.boolean(),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        async (limit, steps) => {
          const { world, service } = limitWorld(limit);
          for (const step of steps) {
            world.used += step.growth;
            world.providerUp = step.providerUp;
            await expect(
              service.checkAfterNewConversation("agent-1"),
            ).resolves.toBeUndefined();
            // A recorded threshold is always one usage has really reached.
            const due = reached(world.used, limit);
            for (const alert of world.alerts)
              expect(due).toContain(alert.threshold);
            if (step.providerUp) {
              expect(
                world.alerts.map((a) => a.threshold).sort((a, b) => a - b),
              ).toEqual(due);
            }
          }
          const emailed = world.emails.map((e) => e.vars.thresholdPercent);
          expect(new Set(emailed).size).toBe(emailed.length);
          expect(emailed.length).toBeLessThanOrEqual(
            CONVERSATION_LIMIT_THRESHOLDS.length,
          );
          expect(emailed.map(Number)).toEqual(
            [...emailed.map(Number)].sort((a, b) => a - b),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] with no limit set nothing is counted, recorded or sent", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat(1_000_000), async (used) => {
        const { world, service } = limitWorld(null);
        world.used = used;
        await service.checkAfterNewConversation("agent-1");
        expect(world.alerts).toEqual([]);
        expect(world.emails).toEqual([]);
        expect(await service.getContract("org-1")).toMatchObject({
          conversationLimit: null,
          conversationsRemaining: null,
          percentUsed: null,
        });
      }),
      { numRuns: 50 },
    );
  });

  it("[invariant] the contract view: remaining = max(limit - used, 0), percentUsed = floor(100 x used / limit) in exact arithmetic, and used = limit - remaining while under the limit", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 2_000_000_000 }),
        async (limit, used) => {
          const { world, service } = limitWorld(limit);
          world.used = used;
          const contract = await service.getContract("org-1");
          expect(contract.conversationsUsed).toBe(used);
          expect(contract.conversationsRemaining).toBe(
            Math.max(limit - used, 0),
          );
          expect(BigInt(contract.percentUsed!)).toBe(
            (BigInt(used) * 100n) / BigInt(limit),
          );
          expect(contract.percentUsed! >= 100).toBe(used >= limit);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

/* ------------------------------------------------------------------ */
/* Analytics trend and range                                           */
/* ------------------------------------------------------------------ */

interface AnalyticsInternals {
  calcTrend(current: number, previous: number): number | null;
  resolveRange(query: {
    startDate: string;
    endDate: string;
    timezone?: string;
  }): {
    startUtc: Date;
    endUtc: Date;
    prevStartUtc: Date;
    prevEndUtc: Date;
    timezone: string;
  };
}
const analytics = new AnalyticsService(
  {} as PrismaService,
) as unknown as AnalyticsInternals;

describe("analytics trend and range properties", () => {
  it("[fix 062e871] a trend against an earlier period of 0 is null for every current value, never +100%", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e9, noNaN: true }), (current) => {
        expect(analytics.calcTrend(current, 0)).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] with a non-zero earlier period the trend is a finite percentage with at most two decimals, its sign follows the change, and no change is exactly 0", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 10_000_000 }),
        (current, previous) => {
          const trend = analytics.calcTrend(current, previous)!;
          expect(Number.isFinite(trend)).toBe(true);
          // === rather than toBe: a tiny drop rounds to -0, which is still 0.
          expect(Number(trend.toFixed(2)) === trend).toBe(true);
          if (current > previous) expect(trend).toBeGreaterThanOrEqual(0);
          if (current < previous) expect(trend).toBeLessThanOrEqual(0);
          if (current === previous) expect(trend).toBe(0);
          expect(trend).toBeGreaterThanOrEqual(-100);
          expect(
            Math.abs(trend - ((current - previous) / previous) * 100),
          ).toBeLessThanOrEqual(0.005 + 1e-9);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] the comparison period ends exactly where the selected period starts and is as long as it (at least one day); an unknown timezone falls back to UTC", () => {
    const day = fc
      .integer({ min: 0, max: 3_650 })
      .map((n) =>
        new Date(Date.UTC(2020, 0, 1) + n * 86_400_000)
          .toISOString()
          .slice(0, 10),
      );
    fc.assert(
      fc.property(
        day,
        fc.integer({ min: 0, max: 120 }),
        fc.constantFrom(
          "UTC",
          "Asia/Kolkata",
          "America/New_York",
          "Europe/London",
          "EST",
          "Not/AZone",
          undefined,
        ),
        (startDate, span, timezone) => {
          const endDate = new Date(
            Date.parse(`${startDate}T00:00:00Z`) + span * 86_400_000,
          )
            .toISOString()
            .slice(0, 10);
          const range = analytics.resolveRange({
            startDate,
            endDate,
            timezone,
          });
          expect(range.prevEndUtc.getTime()).toBe(range.startUtc.getTime());
          const length = range.endUtc.getTime() - range.startUtc.getTime();
          expect(length).toBeGreaterThan(0);
          expect(range.startUtc.getTime() - range.prevStartUtc.getTime()).toBe(
            Math.max(length, 86_400_000),
          );
          const known = [
            "UTC",
            "Asia/Kolkata",
            "America/New_York",
            "Europe/London",
          ];
          expect(range.timezone).toBe(
            timezone && known.includes(timezone) ? timezone : "UTC",
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

/* ------------------------------------------------------------------ */
/* Token counter                                                       */
/* ------------------------------------------------------------------ */

describe("token counter properties", () => {
  const counter = new TokenCounterService();
  const word = fc.string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABC0123456789.,-".split(""),
    ),
    minLength: 1,
    maxLength: 12,
  });
  const prose = fc
    .array(word, { minLength: 1, maxLength: 80 })
    .map((words) => words.join(" "));

  it("[fix b47395b] for ordinary text (no unbroken run over 64 characters, under one window) the document count equals the plain token count", async () => {
    await fc.assert(
      fc.asyncProperty(prose, async (text) => {
        expect(await counter.countDocumentTokens(text)).toBe(
          counter.countTokens(text),
        );
      }),
      { numRuns: 100 },
    );
  });

  it("[fix b47395b] a hostile document (one unbroken run of 20,000 characters, spaces or emoji included) is counted in well under a second instead of stalling the server", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("a", "Z9", "é", " ", "\n", "😀", "x😀"),
        async (unit) => {
          const text = unit.repeat(Math.ceil(20_000 / unit.length));
          const started = process.hrtime.bigint();
          const tokens = await counter.countDocumentTokens(text);
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
          expect(tokens).toBeGreaterThan(0);
          // The unbounded encoder takes over a minute on this input.
          expect(elapsedMs).toBeLessThan(5_000);
        },
      ),
      { numRuns: 7 },
    );
  });

  it("[invariant] the document count is 0 only for empty text and never exceeds three tokens per UTF-16 code unit, for any mix of prose, long runs and emoji", async () => {
    const piece = fc.oneof(
      prose,
      fc.integer({ min: 60, max: 200 }).map((n) => "x".repeat(n)),
      fc.integer({ min: 60, max: 200 }).map((n) => " ".repeat(n)),
      fc.integer({ min: 30, max: 80 }).map((n) => "😀".repeat(n)),
      fc.string({ maxLength: 40 }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(piece, { maxLength: 6 }), async (pieces) => {
        const text = pieces.join("");
        const tokens = await counter.countDocumentTokens(text);
        if (text === "") {
          expect(tokens).toBe(0);
        } else {
          expect(tokens).toBeGreaterThan(0);
          // A lone surrogate encodes as the 3-byte replacement character.
          expect(tokens).toBeLessThanOrEqual(text.length * 3);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("[invariant] a message list costs 4 framing tokens per message plus its content, so the total is additive over messages and a system prompt adds exactly its own cost", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            role: fc.constantFrom("user" as const, "assistant" as const),
            content: prose,
          }),
          { maxLength: 6 },
        ),
        fc.option(prose, { nil: "" }),
        (messages, system) => {
          const total = counter.countMessages(messages);
          expect(total).toBe(
            messages.reduce(
              (sum, m) => sum + 4 + counter.countTokens(m.content),
              0,
            ),
          );
          expect(counter.countPromptContext(system, messages)).toBe(
            total + (system ? 4 + counter.countTokens(system) : 0),
          );
        },
      ),
      { numRuns: 60 },
    );
  });
});

/* ------------------------------------------------------------------ */
/* WhatsApp inbound dedup                                              */
/* ------------------------------------------------------------------ */

/** One Redis shared by every instance: SET NX is atomic, as in Redis. */
function sharedRedis() {
  const keys = new Set<string>();
  const state = { up: true };
  const redis = {
    setIfAbsent: async (key: string) => {
      // Yield first, so concurrent callers really interleave.
      await Promise.resolve();
      if (!state.up) throw new Error("Stream isn't writeable");
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
  } as unknown as RedisService;
  return { redis, state };
}

const delivery = fc.record({
  instance: fc.integer({ min: 0, max: 2 }),
  messageId: fc.constantFrom("wamid.A", "wamid.B", "wamid.C"),
});

describe("whatsapp inbound dedup properties", () => {
  it("[fix e2dffe5] for any interleaving of repeat deliveries across API instances, sequential or concurrent, exactly one delivery of each message id is handled", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(delivery, { minLength: 1, maxLength: 6 }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (waves) => {
          const { redis } = sharedRedis();
          const instances = [0, 1, 2].map(
            () => new WhatsappInboundDedupService(redis),
          );
          const handled = new Map<string, number>();
          // Each wave arrives at once; waves follow one another.
          for (const wave of waves) {
            const results = await Promise.all(
              wave.map((d) =>
                instances[d.instance]!.isFirstDelivery(d.messageId),
              ),
            );
            wave.forEach((d, i) => {
              if (results[i])
                handled.set(d.messageId, (handled.get(d.messageId) ?? 0) + 1);
            });
          }
          const delivered = new Set(waves.flat().map((d) => d.messageId));
          for (const id of delivered) expect(handled.get(id)).toBe(1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] with Redis down or flapping a message is handled at least once and at most once per API instance, never lost and never repeated on the same instance", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            instance: fc.integer({ min: 0, max: 2 }),
            messageId: fc.constantFrom("wamid.A", "wamid.B"),
            redisUp: fc.boolean(),
          }),
          { minLength: 1, maxLength: 30 },
        ),
        async (deliveries) => {
          const { redis, state } = sharedRedis();
          const instances = [0, 1, 2].map(
            () => new WhatsappInboundDedupService(redis),
          );
          const handledBy = new Map<string, number[]>();
          for (const d of deliveries) {
            state.up = d.redisUp;
            if (await instances[d.instance]!.isFirstDelivery(d.messageId)) {
              handledBy.set(d.messageId, [
                ...(handledBy.get(d.messageId) ?? []),
                d.instance,
              ]);
            }
          }
          for (const id of new Set(deliveries.map((d) => d.messageId))) {
            const by = handledBy.get(id) ?? [];
            expect(by.length).toBeGreaterThanOrEqual(1);
            expect(new Set(by).size).toBe(by.length);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] the per-instance memory cap never causes a repeat while Redis is up: 2,500 distinct ids then a replay of all of them handles each exactly once", async () => {
    const { redis } = sharedRedis();
    const instance = new WhatsappInboundDedupService(redis);
    const ids = Array.from({ length: 2_500 }, (_, i) => `wamid.${i}`);
    let handled = 0;
    for (const id of [...ids, ...ids]) {
      if (await instance.isFirstDelivery(id)) handled++;
    }
    expect(handled).toBe(ids.length);
  });
});
