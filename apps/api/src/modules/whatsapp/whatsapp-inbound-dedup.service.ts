import { Injectable } from "@nestjs/common";

import { AppLogger } from "../../common/logger/app-logger";
import { RedisService } from "../../common/redis/redis.service";

/**
 * Meta delivers webhooks at least once, and a repeat can reach a different API
 * instance than the first delivery did. The message id is therefore recorded in
 * Redis, which every instance shares: the first instance to write it handles
 * the message, the others drop it.
 *
 * Redis is optional in this system. Without it the guard is this instance's own
 * memory, which is the most a single process can know.
 */
@Injectable()
export class WhatsappInboundDedupService {
  private static readonly REMEMBER_SECONDS = 24 * 60 * 60;
  private static readonly LOCAL_CAP = 1000;

  private readonly log = new AppLogger(WhatsappInboundDedupService.name);
  private readonly seenHere = new Set<string>();

  constructor(private readonly redis: RedisService) {}

  /** True for exactly one caller per message id, across all API instances. */
  async isFirstDelivery(messageId: string): Promise<boolean> {
    if (!this.rememberHere(messageId)) return false;
    try {
      return await this.redis.setIfAbsent(
        `wa:inbound:${messageId}`,
        "1",
        WhatsappInboundDedupService.REMEMBER_SECONDS,
      );
    } catch (err) {
      this.log.debug(
        "isFirstDelivery",
        "Redis unavailable, deduplicating on this instance only",
        { err: err instanceof Error ? err.message : String(err) },
      );
      return true;
    }
  }

  private rememberHere(messageId: string): boolean {
    if (this.seenHere.has(messageId)) return false;
    this.seenHere.add(messageId);
    if (this.seenHere.size > WhatsappInboundDedupService.LOCAL_CAP) {
      const oldestFirst = this.seenHere.values();
      const toDrop = Math.floor(WhatsappInboundDedupService.LOCAL_CAP / 2);
      for (let i = 0; i < toDrop; i++) {
        const oldest = oldestFirst.next().value;
        if (oldest !== undefined) this.seenHere.delete(oldest);
      }
    }
    return true;
  }
}
