/**
 * VF-18: in-memory token-bucket rate limit per client IP.
 *
 * Defaults come from the server config (120 requests/min for GET/proxy and
 * 20/min for POST). Excess requests get 429 with a `Retry-After` header.
 * The client IP is the socket address; `x-forwarded-for` (first value) is
 * only trusted when `LIQUIVEST_TRUST_PROXY=1`.
 */
import type { Context, MiddlewareHandler } from "hono";

const CLEANUP_INTERVAL_MS = 60_000;
const BUCKET_IDLE_MS = 5 * 60_000;

export type RateLimitOptions = {
  getPerMin: number;
  postPerMin: number;
  trustProxy: boolean;
  /** Injectable clock for tests. */
  now?: () => number;
};

type Bucket = {
  tokens: number;
  lastRefillMs: number;
};

type NodeEnv = {
  incoming?: {
    socket?: {
      remoteAddress?: string;
    };
  };
};

export function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
  }
  const env = c.env as NodeEnv | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}

export function createRateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const buckets = new Map<string, Bucket>();
  const now = options.now ?? (() => Date.now());

  const cleanupTimer = setInterval(() => {
    const cutoff = now() - BUCKET_IDLE_MS;
    for (const [key, bucket] of buckets) {
      if (bucket.lastRefillMs < cutoff) buckets.delete(key);
    }
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();

  return async (c, next) => {
    if (c.req.path === "/health") return next();

    const currentMs = now();
    const isPost = c.req.method.toUpperCase() === "POST";
    const limit = isPost ? options.postPerMin : options.getPerMin;
    const ratePerMs = limit / 60_000;
    const key = `${clientIp(c, options.trustProxy)}|${isPost ? "post" : "get"}`;

    const bucket = buckets.get(key) ?? {
      tokens: limit,
      lastRefillMs: currentMs,
    };
    const elapsed = Math.max(0, currentMs - bucket.lastRefillMs);
    bucket.tokens = Math.min(limit, bucket.tokens + elapsed * ratePerMs);
    bucket.lastRefillMs = currentMs;
    buckets.set(key, bucket);

    if (bucket.tokens < 1) {
      const retryAfter = Math.max(
        1,
        Math.ceil((1 - bucket.tokens) / ratePerMs / 1000),
      );
      return c.json(
        { error: "Too many requests" },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }
    bucket.tokens -= 1;
    await next();
  };
}
