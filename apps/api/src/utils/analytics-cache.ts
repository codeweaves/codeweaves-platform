import { isOrgScoped, TenantFilterUser } from "./tenant-filter";

/**
 * Short-lived result cache for the analytics read endpoints.
 *
 * Why: each endpoint aggregates the whole date window from raw rows (80,000 to
 * 170,000 rows per query at 50,000 sessions per org, several queries per
 * endpoint). The dashboard asks for the same answer many times: the overview
 * and the analytics page share endpoints, the analytics page polls every 60 s,
 * and every teammate in an org asks the same question.
 *
 * What it does:
 *   - Identical requests that overlap share ONE computation (no staleness).
 *   - A finished result is reused for `ANALYTICS_CACHE_TTL_MS` (default 20 s).
 *     Keep it below the dashboard's 60 s poll, or a poll can return the answer
 *     it already has. Set it to 0 to turn the reuse off.
 *
 * What it must never do: serve one tenant's numbers to another. The key holds
 * the caller's scope (their organization, or "platform") and every query
 * field, and a caller with no resolvable scope is never cached. Permission
 * checks run in the guards, before the service, so a cache hit skips no check.
 *
 * It is per API instance and in memory: no Redis traffic, and instances may
 * differ by up to one TTL.
 */

const DEFAULT_TTL_MS = 20_000;
const MAX_ENTRIES = 500;

interface Entry {
  value: Promise<unknown>;
  /** 0 while the computation is still running. */
  expiresAt: number;
}

const entries = new Map<string, Entry>();

export function analyticsCacheTtlMs(): number {
  const raw = process.env.ANALYTICS_CACHE_TTL_MS;
  if (raw === undefined || raw === "") return DEFAULT_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TTL_MS;
}

/** Empties the cache. For tests, and for callers that change analytics data. */
export function clearAnalyticsCache(): void {
  entries.clear();
}

/** Order-independent JSON: `{a:1,b:2}` and `{b:2,a:1}` give the same text. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The cache key, or null when the call must not be cached: an org-scoped user
 * without an organization has no scope to key on (the service rejects them).
 */
export function analyticsCacheKey(
  name: string,
  query: unknown,
  user: TenantFilterUser,
): string | null {
  let scope: string;
  if (isOrgScoped(user)) {
    if (!user.organizationId) return null;
    scope = `org:${user.organizationId}`;
  } else {
    scope = "platform";
  }
  return `${name}|${scope}|${stableStringify(query)}`;
}

function evictExpired(now: number): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) entries.delete(key);
  }
  // Still full: drop the oldest. A Map iterates in insertion order.
  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function cachedAnalytics<T>(
  key: string | null,
  compute: () => Promise<T>,
): Promise<T> {
  if (key === null) return compute();

  const now = Date.now();
  const hit = entries.get(key);
  if (hit && (hit.expiresAt === 0 || hit.expiresAt > now)) {
    return hit.value as Promise<T>;
  }

  if (entries.size >= MAX_ENTRIES) evictExpired(now);

  const ttl = analyticsCacheTtlMs();
  const entry: Entry = { value: Promise.resolve(), expiresAt: 0 };
  entry.value = compute().then(
    (result) => {
      // Reuse starts when the answer is ready, not when the work began.
      if (ttl > 0) entry.expiresAt = Date.now() + ttl;
      else if (entries.get(key) === entry) entries.delete(key);
      return result;
    },
    (error: unknown) => {
      // A failure is never reused: the next caller tries again.
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    },
  );
  entries.set(key, entry);
  return entry.value as Promise<T>;
}

/**
 * Method decorator for `(query, user) => Promise<result>` service methods.
 * `name` must be unique per method: it separates their entries.
 */
export function CachedAnalytics(name: string): MethodDecorator {
  return (_target, _propertyKey, descriptor: PropertyDescriptor) => {
    const original = descriptor.value as (
      this: unknown,
      query: unknown,
      user: TenantFilterUser,
    ) => Promise<unknown>;
    descriptor.value = function (
      this: unknown,
      query: unknown,
      user: TenantFilterUser,
    ): Promise<unknown> {
      return cachedAnalytics(analyticsCacheKey(name, query, user), () =>
        original.call(this, query, user),
      );
    };
    return descriptor;
  };
}
