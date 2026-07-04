import type { FastifyReply } from "fastify";

type RateLimitBucket = {
  count: number;
  resetsAt: number;
};

const buckets = new Map<string, RateLimitBucket>();

const SWEEP_INTERVAL_MS = 60_000;
let nextSweepAt = Date.now() + SWEEP_INTERVAL_MS;

function sweepExpiredBuckets(now: number) {
  if (now < nextSweepAt) {
    return;
  }

  nextSweepAt = now + SWEEP_INTERVAL_MS;

  for (const [key, bucket] of buckets) {
    if (now >= bucket.resetsAt) {
      buckets.delete(key);
    }
  }
}

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  resetsAt: number;
};

export interface RateLimitRedisClient {
  status: string;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface RateLimitStoreLogger {
  warn(payload: Record<string, unknown>, message: string): void;
}

let redisClient: RateLimitRedisClient | null = null;
let storeLogger: RateLimitStoreLogger | null = null;
let nextFallbackWarnAt = 0;

const REDIS_KEY_PREFIX = "ratelimit:";

// Fixed-window counter: increment, arm the window TTL on first hit, and
// return both atomically so concurrent replicas cannot double-admit.
const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

export function configureRateLimitStore(options: {
  redis: RateLimitRedisClient | null;
  logger?: RateLimitStoreLogger;
}) {
  redisClient = options.redis;
  storeLogger = options.logger ?? null;
}

export async function checkRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
  if (redisClient && redisClient.status === "ready") {
    try {
      return await checkRateLimitRedis(redisClient, key, limit, windowMs);
    } catch (error) {
      warnFallback(error);
    }
  }

  return checkRateLimitLocal(key, limit, windowMs);
}

async function checkRateLimitRedis(
  client: RateLimitRedisClient,
  key: string,
  limit: number,
  windowMs: number
): Promise<RateLimitDecision> {
  const result = (await client.eval(RATE_LIMIT_SCRIPT, 1, `${REDIS_KEY_PREFIX}${key}`, windowMs)) as [number, number];
  const count = Number(result[0]);
  const ttlMs = Number(result[1]);
  const resetsAt = Date.now() + Math.max(0, ttlMs);

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    resetsAt
  };
}

export function checkRateLimitLocal(key: string, limit: number, windowMs: number): RateLimitDecision {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const bucket = buckets.get(key);

  if (!bucket || now >= bucket.resetsAt) {
    const nextBucket = {
      count: 1,
      resetsAt: now + windowMs
    };
    buckets.set(key, nextBucket);
    return {
      allowed: true,
      remaining: limit - 1,
      resetsAt: nextBucket.resetsAt
    } satisfies RateLimitDecision;
  }

  if (bucket.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      resetsAt: bucket.resetsAt
    } satisfies RateLimitDecision;
  }

  bucket.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - bucket.count),
    resetsAt: bucket.resetsAt
  } satisfies RateLimitDecision;
}

function warnFallback(error: unknown) {
  const now = Date.now();

  if (now < nextFallbackWarnAt) {
    return;
  }

  nextFallbackWarnAt = now + SWEEP_INTERVAL_MS;
  storeLogger?.warn(
    {
      category: "rate-limit",
      event: "rate-limit-redis-fallback",
      error: error instanceof Error ? error.message : String(error)
    },
    "rate-limit-redis-fallback"
  );
}

export function buildRateLimitKey(scope: string, identity: string | null | undefined, fallback: string) {
  return `${scope}:${identity ?? fallback}`;
}

export function applyRateLimitHeaders(
  reply: FastifyReply,
  decision: RateLimitDecision,
  options: {
    limit: number;
    windowMs: number;
  }
) {
  const resetSeconds = Math.max(1, Math.ceil((decision.resetsAt - Date.now()) / 1000));

  reply.header("RateLimit-Limit", String(options.limit));
  reply.header("RateLimit-Remaining", String(decision.remaining));
  reply.header("RateLimit-Reset", String(resetSeconds));
  reply.header("RateLimit-Policy", `${options.limit};w=${Math.ceil(options.windowMs / 1000)}`);

  if (!decision.allowed) {
    reply.header("Retry-After", String(resetSeconds));
  }
}
