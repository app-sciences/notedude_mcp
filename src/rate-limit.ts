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

const DAY_MS = 86_400_000;

/**
 * Gate for `create_audio_note`: a per-user daily quota plus a global circuit breaker that
 * bounds total transcription spend regardless of how many accounts exist.
 */
export function createAudioNoteGate(
  limiter: RateLimiter,
  uid: string,
  limits: { perUserPerDay: number; globalPerDay: number },
): () => Promise<void> {
  return async () => {
    const user = await limiter.check(
      `audio:${uid}`,
      limits.perUserPerDay,
      DAY_MS,
    );
    if (!user.allowed) throw new RateLimitError(user.retryAfterSeconds);
    const global = await limiter.check(
      "audio:global",
      limits.globalPerDay,
      DAY_MS,
    );
    if (!global.allowed) throw new RateLimitError(global.retryAfterSeconds);
  };
}
