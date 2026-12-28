/**
 * closingBuckets.ts — pure (vscode-free) timing of the ⏳ closing status line
 * ("⏳ Kapatma: <what still runs> · bitiş ~HH:MM"). A your-turn session that only
 * waits on a background job is listed under In background until it is overdue
 * (OVERDUE_GRACE_SEC past its finish time, or NO_DUE_IDLE_SEC idle without one);
 * then it returns to Your turn flagged late, unless the continuity daemon follows
 * it. A session cut in the middle of a turn that the daemon follows waits there too.
 * What a ⏳ session waits for ends with its process, so without the daemon that row is interrupted.
 */
import type { ClosingTiming, SessionView } from "./providers/types";

/** `sub` of a session whose process ended in the middle of a turn or while it waited on a job: it asked nothing, it has to go on. */
export const INTERRUPTED = "interrupted";

/** `sub` of a session whose work already goes on in another tab: it needs nothing from you. */
export const MOVED = "moved to a new tab";

export const OVERDUE_GRACE_SEC = 5 * 60;
export const NO_DUE_IDLE_SEC = 90 * 60;

// "bitiş ~06:15", "bitis 06:15", "finish ~6:15", "due: 06:15"
const DUE_RE = /(?<![\p{L}\p{N}])(?:biti[sş]|finish|due)\s*:?\s*~?\s*(\d{1,2}):(\d{2})(?!\d)/iu;

/** The finish clock named in a ⏳ line, or undefined. */
export function parseDueClock(text: string): { h: number; m: number } | undefined {
  const m = DUE_RE.exec(text);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? { h, m: min } : undefined;
}

/** Epoch sec of the first local h:m at or after the minute of `fromSec` (23:50 -> 00:30 is the next day). */
export function resolveDueSec(h: number, m: number, fromSec: number): number {
  const fromMin = Math.floor(fromSec / 60) * 60;
  const d = new Date(fromMin * 1000);
  d.setHours(h, m, 0, 0);
  if (d.getTime() / 1000 < fromMin) d.setDate(d.getDate() + 1);
  return d.getTime() / 1000;
}

/** Finish time and overdue state of a ⏳ line whose turn ended at `endedSec` (its final assistant message). */
export function pendingTiming(text: string, endedSec: number, nowSec: number): ClosingTiming {
  const clock = parseDueClock(text);
  if (!clock) return { dueMs: null, overdue: nowSec - endedSec >= NO_DUE_IDLE_SEC };
  const dueSec = resolveDueSec(clock.h, clock.m, endedSec);
  return { dueMs: dueSec * 1000, overdue: nowSec > dueSec + OVERDUE_GRACE_SEC };
}

/** In background: a moved session, an on-time ⏳ row or one the continuity daemon brings on, unless it asks you something (a 🟡 inside the line). */
export function isBackground(v: SessionView): boolean {
  if (v.sub === MOVED) return true;
  return (v.followed === true || (!!v.closingTiming && !v.closingTiming.overdue)) && !v.closing?.text.includes("🟡");
}

/** Local "HH:MM" of an epoch ms. */
export function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Tooltip line of a ⏳ row: its finish time, or the overdue warning ("" for an on-time row without one). */
export function timingNote(t: ClosingTiming): string {
  const due = t.dueMs !== null ? fmtClock(t.dueMs) : "";
  if (t.overdue) return due ? `past its finish time (~${due}); may be stuck` : "no finish time and idle 90+ min; may be stuck";
  return due ? `finish: ~${due}` : "";
}

/** A ⏳ session the continuity daemon follows (its status.json `watch` entry). */
export interface WatchEntry {
  state: string; // planned | queued | acting | nudged | gave_up | skipped
  next: number | null; // epoch sec of its next step
}

export const WATCH_FRESH_SEC = 120;
const WATCHING = ["planned", "queued", "acting", "nudged"];

/** The `watch` map of continuity's status.json text, or null when it is malformed, stale (`ts` over 120 s old) or has none. */
export function parseWatch(text: string | undefined, nowSec: number): Map<string, WatchEntry> | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  const d = doc as { ts?: unknown; watch?: unknown } | null;
  if (!d || typeof d !== "object" || typeof d.ts !== "number" || Math.abs(nowSec - d.ts) > WATCH_FRESH_SEC) return null;
  if (!d.watch || typeof d.watch !== "object" || Array.isArray(d.watch)) return null;
  const out = new Map<string, WatchEntry>();
  for (const [sid, e] of Object.entries(d.watch as Record<string, unknown>)) {
    const w = e as { state?: unknown; next?: unknown } | null;
    if (!w || typeof w !== "object" || typeof w.state !== "string") continue;
    out.set(sid, { state: w.state, next: typeof w.next === "number" && Number.isFinite(w.next) ? w.next : null });
  }
  return out;
}

/** A ⏳ row that waits for nothing any more: its process is gone. Its tooltip keeps the line. */
function interrupted(v: SessionView): SessionView {
  const tooltip = v.tooltip.replace(`status: ${v.sub}`, `status: ${INTERRUPTED}`) + "\nits process ended before that finished; it goes on once you open its tab and send a message";
  return { ...v, sub: INTERRUPTED, tooltip, closing: undefined, closingTiming: undefined };
}

/** Marks the ⏳ and interrupted rows the continuity daemon brings on by itself; a ⏳ row without a process that it does not bring on is interrupted. */
export function markFollowed(views: SessionView[], watch: ReadonlyMap<string, WatchEntry> | null): SessionView[] {
  if (!watch) return views;
  const follows = (v: SessionView): boolean =>
    v.provider === "claude" && (!!v.closingTiming || v.sub === INTERRUPTED) && WATCHING.includes(watch.get(v.sessionId)?.state ?? "");
  const cut = (v: SessionView): boolean => v.processGone === true && !!v.closingTiming && !v.closing?.text.includes("🟡");
  return views.map((v) => (follows(v) ? { ...v, followed: true } : cut(v) ? interrupted(v) : v));
}

/**
 * The late flag and meta label of a ⏳ row under its continuity watch entry:
 * handed over (skipped) is not late; a late row the daemon follows is quietly
 * "watched"; one it gave up on keeps the late flag as "gave up".
 */
export function watchedLate(late: string, w: WatchEntry | undefined): { late: string; watch: string } {
  if (!w) return { late, watch: "" };
  if (w.state === "skipped") return { late: "", watch: "" };
  if (!late) return { late, watch: "" };
  if (WATCHING.includes(w.state)) return { late: "", watch: w.next !== null ? `watched · next ${fmtClock(w.next * 1000)}` : "watched" };
  if (w.state === "gave_up") return { late, watch: "gave up" };
  return { late, watch: "" };
}

/** In background rows by finish time (none last) after the other rows, which keep their order. */
export function backgroundByDue(views: SessionView[]): SessionView[] {
  const due = (v: SessionView): number => v.closingTiming?.dueMs ?? Number.MAX_SAFE_INTEGER;
  const bg = views.filter((v) => isBackground(v)).sort((a, b) => due(a) - due(b));
  return [...views.filter((v) => !isBackground(v)), ...bg];
}
