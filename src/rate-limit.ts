import { createHash } from "node:crypto";

export interface RateLimitStore {
  /** Atomically increments the counter and returns its new value. */
  increment(key: string, expiresAt: number): Promise<number>;
}

export type RateLimitResult =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Fixed-window limiter. Keys are hashed so addresses and uids are never stored raw. */
export class RateLimiter {
  constructor(
    private readonly store: RateLimitStore,
    private readonly now: () => number = Date.now,
  ) {}

  async check(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("limit must be a positive integer.");
    }
    const now = this.now();
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const windowEnd = windowStart + windowMs;
    const hashed = createHash("sha256").update(key).digest("hex");
    const count = await this.store.increment(
      `${hashed}:${windowStart}`,
      windowEnd,
    );
    if (count <= limit) return { allowed: true };
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((windowEnd - now) / 1000)),
    };
  }
}

export class RateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Rate limit reached.");
    this.name = "RateLimitError";
  }
}
