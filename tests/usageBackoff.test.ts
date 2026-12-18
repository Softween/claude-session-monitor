import { describe, it, expect } from "vitest";
import {
  ACTIVE_429_CAP_SEC,
  OTHER_429_CAP_SEC,
  after429,
  afterRejected,
  backoffHolds,
  rejectedBackoffSec,
  usage429BackoffSec,
} from "../src/usageBackoff";
import type { OfficialSnapshot } from "../src/core";

const NOW = 1_780_000_000;
const ok = (ts = NOW): OfficialSnapshot => ({ gauges: [{ key: "session", label: "5h", pct: 40, resetMs: null }], ts, attemptTs: ts });

describe("usage429BackoffSec", () => {
  it("doubles from 60 s per 429 in a row up to the cap", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => usage429BackoffSec(n, undefined, ACTIVE_429_CAP_SEC))).toEqual([60, 120, 240, 300, 300, 300]);
    expect([1, 2, 3, 4, 5, 6].map((n) => usage429BackoffSec(n, undefined, OTHER_429_CAP_SEC))).toEqual([60, 120, 240, 480, 960, 1800]);
  });
  it("never waits less than Retry-After, which is honored up to 15 min", () => {
    expect(usage429BackoffSec(1, 200, ACTIVE_429_CAP_SEC)).toBe(200);
    expect(usage429BackoffSec(1, 600, ACTIVE_429_CAP_SEC)).toBe(600); // above the growth cap: the server wins
    expect(usage429BackoffSec(1, 5000, ACTIVE_429_CAP_SEC)).toBe(900);
  });
  it("a short Retry-After does not cut the grown wait or go below 60 s", () => {
    expect(usage429BackoffSec(1, 5, ACTIVE_429_CAP_SEC)).toBe(60);
    expect(usage429BackoffSec(3, 30, ACTIVE_429_CAP_SEC)).toBe(240);
  });
});

describe("after429", () => {
  it("grows across consecutive 429s and starts over after a success", () => {
    let s: OfficialSnapshot = ok(NOW - 100);
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const next = after429(s, NOW + i, undefined, ACTIVE_429_CAP_SEC);
      waits.push(next.backoffSec);
      s = next;
    }
    expect(waits).toEqual([60, 120, 240, 300, 300]);
    expect(s.streak429).toBe(5);
    expect(s.backoffUntil).toBe(NOW + 4 + 300);
    expect(s.gauges).toEqual(ok().gauges); // last-known gauges stay
    // A success writes a fresh snapshot (pollUsage / pollOtherAccounts): the next 429 is the first again.
    const again = after429(ok(NOW + 400), NOW + 430, undefined, ACTIVE_429_CAP_SEC);
    expect(again.streak429).toBe(1);
    expect(again.backoffSec).toBe(60);
  });
  it("uses Retry-After when it is the longer wait", () => {
    const next = after429(ok(), NOW, 420, ACTIVE_429_CAP_SEC);
    expect(next).toMatchObject({ attemptTs: NOW, backoffSec: 420, backoffUntil: NOW + 420, streak429: 1 });
  });
  it("keeps a rejected account stale but holds the 429 wait for any token", () => {
    const rejected = afterRejected(ok(), NOW, "aaaaaaaaaaaa");
    const next = after429(rejected, NOW + 10, undefined, OTHER_429_CAP_SEC);
    expect(next.tokenStale).toBe(true);
    expect(next.rejectStreak).toBe(1);
    expect(next.rejectedFp).toBeUndefined();
    expect(backoffHolds(next, NOW + 20, "bbbbbbbbbbbb")).toBe(true);
  });
});

describe("rejected token cadence", () => {
  it("waits 30 min, doubling per rejection in a row up to 4 h", () => {
    expect([1, 2, 3, 4, 5, 9].map(rejectedBackoffSec)).toEqual([1800, 3600, 7200, 14400, 14400, 14400]);
  });
  it("afterRejected marks the snapshot stale, grows the streak and keeps the token fingerprint", () => {
    const first = afterRejected(ok(), NOW, "aaaaaaaaaaaa");
    expect(first).toMatchObject({ tokenStale: true, rejectStreak: 1, rejectedFp: "aaaaaaaaaaaa", backoffSec: 1800, backoffUntil: NOW + 1800 });
    const second = afterRejected(first, NOW + 1800, "aaaaaaaaaaaa");
    expect(second).toMatchObject({ rejectStreak: 2, backoffSec: 3600, backoffUntil: NOW + 1800 + 3600 });
    expect(second.gauges).toEqual(ok().gauges);
  });
  it("a rejection ends a 429 streak", () => {
    const throttled = after429(after429(ok(), NOW, undefined, OTHER_429_CAP_SEC), NOW + 60, undefined, OTHER_429_CAP_SEC);
    expect(throttled.streak429).toBe(2);
    const rejected = afterRejected(throttled, NOW + 200, "aaaaaaaaaaaa");
    expect(rejected.streak429).toBeUndefined();
    expect(after429(rejected, NOW + 300, undefined, OTHER_429_CAP_SEC).backoffSec).toBe(60);
  });
  it("the same token waits out the backoff, another token is tried at once", () => {
    const s = afterRejected(ok(), NOW, "aaaaaaaaaaaa");
    expect(backoffHolds(s, NOW + 60, "aaaaaaaaaaaa")).toBe(true);
    expect(backoffHolds(s, NOW + 60, "bbbbbbbbbbbb")).toBe(false);
    expect(backoffHolds(s, NOW + 60, undefined)).toBe(true); // no token to compare: keep waiting
    expect(backoffHolds(s, NOW + 1800, "aaaaaaaaaaaa")).toBe(false); // the wait is over
  });
  it("holds nothing without a backoff, and a snapshot from before this change waits as before", () => {
    expect(backoffHolds(undefined, NOW)).toBe(false);
    expect(backoffHolds(ok(), NOW, "aaaaaaaaaaaa")).toBe(false);
    const legacy: OfficialSnapshot = { ...ok(), backoffUntil: NOW + 1800, backoffSec: 1800, tokenStale: true };
    expect(backoffHolds(legacy, NOW + 60, "bbbbbbbbbbbb")).toBe(true);
  });
});
