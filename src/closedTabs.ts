/**
 * closedTabs.ts - the sessions whose tab was just closed in this window, or whose row was. Such a row stood in the list until
 * the process had ended, and one of another Mac until word of that had come from there, up to minutes on a bad line. It
 * leaves at once now (an optimistic update), whatever the session does, and is back when that turns out to go on.
 *
 * A tab that moves to another group is closed there and opened anew, so an entry goes again as soon as its session has a
 * tab or another process. Kept in memory only: after a reload nothing counts as closed. No `vscode` import.
 */
import type { SessionView } from "./providers/types";

const KEEP_MS = 10 * 60_000; // by then the process has ended, or its row says what is known
const STILL_MS = 2 * 60_000; // a turn that goes on for longer than this did not end with its tab: it uses the limit, so it is listed
const SAME_MS = 500; // as for a dismissed session (dismissals.ts)

/** The Claude Code tabs of the window at one refresh. */
export interface TabLook<T> {
  tabs: readonly { tab: T; label: string; sid?: string }[];
  held: ReadonlyMap<string, { tab: T }>; // the tab the list counts for each session
  pids: ReadonlyMap<string, number>; // the process here of each session
}

interface Closed<T> {
  at: number; // epoch ms, moved on to the end of the turn of then
  working: boolean; // that turn is not over
  label: string;
  before: ReadonlySet<T>; // the tabs that were open until then, it among them
  tab: T | undefined; // none: its row was closed, and it has no tab here
  pid: number | undefined;
}

export class ClosedTabs<T> {
  private readonly closed = new Map<string, Closed<T>>(); // by session id

  /** `tab` left the window; false when it is not known whose it was. `look` and `rows` are of the last refresh before that. */
  add(tab: T, look: TabLook<T>, rows: readonly SessionView[], nowMs: number): boolean {
    const known = look.tabs.find((t) => t.tab === tab);
    const sid = known?.sid ?? [...look.held].find(([, t]) => t.tab === tab)?.[0];
    if (!known || !sid) return false;
    this.put(sid, rows.some((v) => v.sessionId === sid && v.bucket === "working"), known.label, tab, look, nowMs);
    return true;
  }

  /** The row `v` was closed: it goes before its session has ended and before its tab does. */
  hide(v: SessionView, look: TabLook<T>, nowMs: number): void {
    this.put(v.sessionId, v.bucket === "working", v.title, look.held.get(v.sessionId)?.tab, look, nowMs);
  }

  /** The session was not closed after all. */
  show(sid: string): void {
    this.closed.delete(sid);
  }

  private put(sid: string, working: boolean, label: string, tab: T | undefined, look: TabLook<T>, nowMs: number): void {
    this.closed.set(sid, { at: nowMs, working, label, before: new Set(look.tabs.map((t) => t.tab)), tab, pid: look.pids.get(sid) });
  }

  /** Forgets those that are open again, and what is too old. */
  update(look: TabLook<T>, nowMs: number): void {
    for (const [sid, c] of this.closed) if (nowMs - c.at > KEEP_MS || isOpen(sid, c, look)) this.closed.delete(sid);
  }

  /** What is known of the row's tab; an ended session is listed only where the user wants to see those. */
  private of(v: SessionView): Closed<T> | undefined {
    return v.provider === "claude" && v.bucket !== "ended" ? this.closed.get(v.sessionId) : undefined;
  }

  /** `v` is the row of a closed tab. Something new in one that was idle then means that it goes on; one at work has a moment to end. */
  hides(v: SessionView): boolean {
    const c = this.of(v);
    if (!c) return false;
    return c.working ? v.bucket !== "working" || v.lastActivityMs <= c.at + STILL_MS : v.lastActivityMs <= c.at + SAME_MS;
  }

  /** `views`, one row a session, without those. */
  list(views: SessionView[], nowMs: number): SessionView[] {
    return views.filter((v) => {
      const hidden = this.hides(v);
      const c = this.of(v);
      if (c?.working && v.bucket !== "working") this.closed.set(v.sessionId, { ...c, at: nowMs, working: false }); // the end of its answer is no new activity
      else if (c && !hidden) this.closed.delete(v.sessionId);
      return !hidden;
    });
  }
}

/** The session has a tab in the window or runs anew. Until VS Code has recorded a moved tab only its label tells whose it is. */
function isOpen<T>(sid: string, c: Closed<T>, { tabs, held, pids }: TabLook<T>): boolean {
  const pid = pids.get(sid);
  const own = held.get(sid);
  return (pid !== undefined && pid !== c.pid) || (!!own && own.tab !== c.tab) || tabs.some((t) => !c.before.has(t.tab) && (t.sid === sid || t.label === c.label));
}
