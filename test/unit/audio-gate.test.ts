import { describe, expect, it } from "vitest";

import {
  createAudioNoteGate,
  RateLimitError,
  RateLimiter,
} from "../../src/rate-limit.js";
import { FakeRateLimitStore } from "../helpers/fake-oauth.js";

function gateFor(uid: string, limiter: RateLimiter) {
  return createAudioNoteGate(limiter, uid, {
    perUserPerDay: 2,
    globalPerDay: 3,
  });
}

describe("createAudioNoteGate", () => {
  it("limits each user separately", async () => {
    const limiter = new RateLimiter(new FakeRateLimitStore(), () => 0);
    const alice = gateFor("alice", limiter);
    await alice();
    await alice();
    await expect(alice()).rejects.toBeInstanceOf(RateLimitError);
    await expect(gateFor("bob", limiter)()).resolves.toBeUndefined();
  });

  it("trips a global circuit breaker across all users", async () => {
    const limiter = new RateLimiter(new FakeRateLimitStore(), () => 0);
    await gateFor("a", limiter)();
    await gateFor("b", limiter)();
    await gateFor("c", limiter)();
    await expect(gateFor("d", limiter)()).rejects.toBeInstanceOf(
      RateLimitError,
    );
  });
});
