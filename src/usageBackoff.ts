// Usage API backoff after a 429 or a rejected token. Pure: the extension writes
// the returned snapshot, and every VS Code window waits it out through that file.
import type { OfficialSnapshot } from "./core";

/**
 * Longest 429 wait for the active login. Its token is also read by every running
 * Claude Code CLI and by claude-switch, which caps the same token at 300 s; the
 * 15 min doubling cap before 2.20.2 left the active gauges stale while the 5h limit moved.
 */
export const ACTIVE_429_CAP_SEC = 300;
/** Longest 429 wait for any other account: only this extension and claude-switch (cap 1800 s there too) read its token. */
export const OTHER_429_CAP_SEC = 1800;
/** A Retry-After is honored up to this. */
export const RETRY_AFTER_MAX_SEC = 900;
/**
 * A rejected token waits 30 min, doubling per rejection in a row up to 4 h. Measured
 * 2026-12-08..18: one account stayed rejected for 9 days (199 tries every 30 min) and the
 * three that recovered did so with a new token, which is tried at once (backoffHolds).
 */
export const REJECTED_BASE_SEC = 1800;
export const REJECTED_CAP_SEC = 4 * 3600;

type Backoff = OfficialSnapshot & { backoffUntil: number; backoffSec: number };

/** The n-th 429 in a row waits 60 s doubling per repeat up to capSec, never less than the server's Retry-After (up to 15 min). */
export function usage429BackoffSec(streak: number, retryAfterSec: number | undefined, capSec: number): number {
  const grown = Math.min(capSec, 60 * 2 ** (Math.max(1, streak) - 1));
  return Math.max(grown, Math.min(RETRY_AFTER_MAX_SEC, retryAfterSec ?? 0));
}

/** The n-th rejection in a row of an account's token: 30 min doubling up to 4 h. */
export function rejectedBackoffSec(streak: number): number {
  return Math.min(REJECTED_CAP_SEC, REJECTED_BASE_SEC * 2 ** (Math.max(1, streak) - 1));
}

/** Snapshot after a 429: one more in the streak. A success writes a fresh snapshot, which ends it. */
export function after429(cur: OfficialSnapshot, nowSec: number, retryAfterSec: number | undefined, capSec: number): Backoff & { streak429: number } {
  const streak429 = (cur.streak429 ?? 0) + 1;
  const b = usage429BackoffSec(streak429, retryAfterSec, capSec);
  const { rejectedFp: _f, ...rest } = cur; // a 429 wait holds for any token
  return { ...rest, attemptTs: nowSec, backoffUntil: nowSec + b, backoffSec: b, streak429 };
}

/** Snapshot after an account's token was rejected (401/403): stale, with the rejected token's fingerprint so another token is tried at once. */
export function afterRejected(cur: OfficialSnapshot, nowSec: number, tokenFp: string | undefined): Backoff & { rejectStreak: number } {
  const rejectStreak = (cur.rejectStreak ?? 0) + 1;
  const b = rejectedBackoffSec(rejectStreak);
  const { streak429: _s, ...rest } = cur;
  return { ...rest, attemptTs: nowSec, backoffUntil: nowSec + b, backoffSec: b, tokenStale: true, rejectStreak, rejectedFp: tokenFp };
}

/** Whether the snapshot's backoff still holds at nowSec for the token about to be used: a rejected token's wait ends once the account holds another token. */
export function backoffHolds(snap: OfficialSnapshot | undefined, nowSec: number, tokenFp?: string): boolean {
  if (!snap?.backoffUntil || nowSec >= snap.backoffUntil) return false;
  return !(snap.rejectedFp && tokenFp && tokenFp !== snap.rejectedFp);
}
