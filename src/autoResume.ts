/**
 * autoResume.ts — per-session choice for the limit auto-resume (remote `autoResume`
 * command, the phone's limit card). claudeSessionMonitor.autoResumeAfterReset runs one
 * staggered resume sweep shortly after the 5-hour limit resets; a session it stopped can be
 * switched on for that sweep (also with the setting off) or off (also with it on). The
 * choice is kept in globalState (shared by every window), applies while the session is
 * limited and is dropped once a refresh lists it as not limited, or after 7 days.
 */
import { parseResetToEpoch } from "./core";
import type { SessionView } from "./providers/types";
import type { FleetAutoResume } from "./remote";
import { groupOf } from "./view";

export const OVERRIDES_KEY = "csm.autoResume.overrides";
const OVERRIDE_TTL_MS = 7 * 24 * 3600_000;
const MAX_OVERRIDES = 500;
/** A reset this long past is not swept any more. */
export const RESET_PAST_MS = 10 * 60_000;

export interface AutoResumeOverride {
  enabled: boolean;
  setAt: number; // epoch ms
}

export type Overrides = Record<string, AutoResumeOverride>;

/** The stored overrides that are well-formed and younger than 7 days. */
export function readOverrides(raw: unknown, now: number): Overrides {
  const out: Overrides = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [sid, value] of Object.entries(raw as Record<string, unknown>)) {
    const o = value as Partial<AutoResumeOverride> | null;
    if (typeof o?.enabled !== "boolean" || typeof o.setAt !== "number") continue;
    if (now - o.setAt < OVERRIDE_TTL_MS && o.setAt <= now + 60_000) out[sid] = { enabled: o.enabled, setAt: o.setAt };
  }
  return out;
}

/** `overrides` with one session switched on or off (the newest 500 kept). */
export function withOverride(overrides: Overrides, sessionId: string, enabled: boolean, now: number): Overrides {
  const entries = Object.entries({ ...overrides, [sessionId]: { enabled, setAt: now } });
  return Object.fromEntries(entries.sort((a, b) => b[1].setAt - a[1].setAt).slice(0, MAX_OVERRIDES));
}

/** `overrides` without the sessions a refresh lists as not limited; null when nothing goes. */
export function settledOverrides(overrides: Overrides, views: SessionView[]): Overrides | null {
  const out: Overrides = {};
  let dropped = false;
  for (const [sid, o] of Object.entries(overrides)) {
    const v = views.find((x) => x.provider === "claude" && x.sessionId === sid);
    if (v && groupOf(v) !== "limited") dropped = true;
    else out[sid] = o;
  }
  return dropped ? out : null;
}

/**
 * Whether the sweep can be for this session at all. One stopped by the weekly limit or by a model's own
 * limit is still stopped when the 5-hour window resets, so a prompt typed then only fails again. One that
 * lives on another Mac is stopped by the limit of that Mac's account: it is resumed from there.
 */
export function sweepCovers(v: SessionView): boolean {
  return v.provider === "claude" && !v.runsOn && groupOf(v) === "limited" && v.limitKind !== "weekly" && v.limitKind !== "model";
}

/** Whether the sweep resumes this limited session: its own choice, else the setting (`all`). */
export function autoResumeOn(v: SessionView, overrides: Overrides, all: boolean): boolean {
  return overrides[v.sessionId]?.enabled ?? all;
}

/** The sessions the sweep is for; their reset times decide when it runs. */
export function limitedToResume(views: SessionView[], overrides: Overrides, all: boolean): SessionView[] {
  return views.filter((v) => sweepCovers(v) && autoResumeOn(v, overrides, all));
}

/**
 * When the limit of these sessions resets (epoch ms): the earliest reset not long past, or the
 * 5-hour gauge's when none of them names one; 0 without either. A clock time is read from the
 * moment the session stopped: read from now, one that has just passed would be tomorrow's.
 */
export function nextReset(limited: SessionView[], gaugeResetMs: number | null | undefined, nowMs: number): number {
  const named = limited.flatMap((v) => {
    const at = v.resetText ? parseResetToEpoch(v.resetText, v.lastActivityMs / 1000) : undefined;
    return at ? [at * 1000] : [];
  });
  if (!named.length) return gaugeResetMs ?? 0;
  const open = named.filter((ms) => ms >= nowMs - RESET_PAST_MS);
  return open.length ? Math.min(...open) : 0;
}

/**
 * The sessions the sweep types the resume prompt into: the limited ones it is for that take
 * bulk input. A session the limit did not stop is never typed into: of 123 sweep prompts in
 * the week to 2026-12-23, 119 went to such sessions, 84 of them finished or waiting for an answer.
 */
export function sweepQueue(views: SessionView[], overrides: Overrides, all: boolean): SessionView[] {
  return limitedToResume(views, overrides, all).filter((v) => v.capabilities.bulkInput);
}

/** Whether the sweep still covers a queued session in the newest `views` (it may have continued, or hit the weekly limit, since). */
export function stillLimited(views: SessionView[], sessionId: string): boolean {
  return views.some((v) => v.sessionId === sessionId && sweepCovers(v));
}

/** The snapshot field of a row the sweep covers: on or off, and the scheduled sweep (epoch s) while on; null on other rows. */
export function rowAutoResume(v: SessionView, overrides: Overrides, all: boolean, sweepAtMs: number): FleetAutoResume | null {
  if (!sweepCovers(v)) return null;
  const enabled = autoResumeOn(v, overrides, all);
  return { enabled, at: enabled && sweepAtMs > 0 ? Math.floor(sweepAtMs / 1000) : null };
}
