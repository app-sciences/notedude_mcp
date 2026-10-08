import { describe, expect, it } from "vitest";

import { RateLimiter } from "../../src/rate-limit.js";
import { FakeRateLimitStore } from "../helpers/fake-oauth.js";

describe("RateLimiter", () => {
  it("allows up to the limit then blocks with a retry delay", async () => {
    const clock = { now: 10_000 };
    const limiter = new RateLimiter(new FakeRateLimitStore(), () => clock.now);
    expect(await limiter.check("k", 2, 60_000)).toEqual({ allowed: true });
    expect(await limiter.check("k", 2, 60_000)).toEqual({ allowed: true });
    expect(await limiter.check("k", 2, 60_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 50,
    });
  });

  it("keeps separate counters per key and per window", async () => {
    const clock = { now: 0 };
    const store = new FakeRateLimitStore();
    const limiter = new RateLimiter(store, () => clock.now);
    await limiter.check("a", 1, 1000);
    expect((await limiter.check("b", 1, 1000)).allowed).toBe(true);
    expect((await limiter.check("a", 1, 1000)).allowed).toBe(false);
    clock.now = 1000;
    expect((await limiter.check("a", 1, 1000)).allowed).toBe(true);
  });

  it("never stores the raw key", async () => {
    const store = new FakeRateLimitStore();
    await new RateLimiter(store, () => 0).check("203.0.113.9", 5, 1000);
    expect([...store.counts.keys()].join()).not.toContain("203.0.113.9");
  });

  it("rejects a non-positive limit", async () => {
    const limiter = new RateLimiter(new FakeRateLimitStore(), () => 0);
    await expect(limiter.check("k", 0, 1000)).rejects.toThrow(RangeError);
  });
});
