import { WhatsappInboundDedupService } from "../../../src/modules/whatsapp/whatsapp-inbound-dedup.service";
import type { RedisService } from "../../../src/common/redis/redis.service";

/** One Redis, as every API instance sees it. */
function sharedRedis() {
  const keys = new Map<string, number>();
  return {
    keys,
    setIfAbsent: jest.fn(async (key: string, _value: string, ttl: number) => {
      if (keys.has(key)) return false;
      keys.set(key, ttl);
      return true;
    }),
  };
}

const instanceOn = (redis: unknown) =>
  new WhatsappInboundDedupService(redis as RedisService);

describe("WhatsappInboundDedupService", () => {
  it("accepts a message id the first time it is delivered", async () => {
    const dedup = instanceOn(sharedRedis());

    expect(await dedup.isFirstDelivery("wamid.1")).toBe(true);
  });

  it("rejects a repeat delivery on the same API instance", async () => {
    const dedup = instanceOn(sharedRedis());
    await dedup.isFirstDelivery("wamid.1");

    expect(await dedup.isFirstDelivery("wamid.1")).toBe(false);
  });

  it("rejects a repeat delivery that reaches another API instance", async () => {
    const redis = sharedRedis();
    const [first, second] = [instanceOn(redis), instanceOn(redis)];
    await first.isFirstDelivery("wamid.1");

    expect(await second.isFirstDelivery("wamid.1")).toBe(false);
  });

  it("lets one instance win when both receive the delivery at the same moment", async () => {
    const redis = sharedRedis();
    const [first, second] = [instanceOn(redis), instanceOn(redis)];

    const accepted = await Promise.all([
      first.isFirstDelivery("wamid.1"),
      second.isFirstDelivery("wamid.1"),
    ]);

    expect(accepted.filter(Boolean)).toHaveLength(1);
  });

  it("keeps different message ids apart", async () => {
    const redis = sharedRedis();
    await instanceOn(redis).isFirstDelivery("wamid.1");

    expect(await instanceOn(redis).isFirstDelivery("wamid.2")).toBe(true);
  });

  it("stores the id with an expiry so Redis does not grow without limit", async () => {
    const redis = sharedRedis();
    await instanceOn(redis).isFirstDelivery("wamid.1");

    const [ttl] = [...redis.keys.values()];
    expect(ttl).toBeGreaterThan(0);
  });

  describe("when Redis is unavailable", () => {
    const brokenRedis = () => ({
      setIfAbsent: jest.fn().mockRejectedValue(new Error("redis down")),
    });

    it("still accepts a first delivery, so no customer message is dropped", async () => {
      expect(await instanceOn(brokenRedis()).isFirstDelivery("wamid.1")).toBe(
        true,
      );
    });

    it("still rejects a repeat delivery on the same API instance", async () => {
      const dedup = instanceOn(brokenRedis());
      await dedup.isFirstDelivery("wamid.1");

      expect(await dedup.isFirstDelivery("wamid.1")).toBe(false);
    });
  });
});
