/**
 * closedTabs.ts - the sessions whose tab was just closed in this window. Such a row stood in the list until the process
 * had ended, and one of another Mac until word of that had come from there, up to minutes on a bad line. It leaves at
 * once now, unless the session works on without its tab: that uses the limit, so it stays until the turn is over.
 *
 * A tab that moves to another group is closed there and opened anew, so an entry goes again as soon as its session has a
 * tab or another process. Kept in memory only: after a reload nothing counts as closed. No `vscode` import.
 */
import type { SessionView } from "./providers/types";

const KEEP_MS = 10 * 60_000; // by then the process has ended, or its row says what is known
const SAME_MS = 500; // as for a dismissed session (dismissals.ts)

/** The Claude Code tabs of the window at one refresh. */
export interface TabLook<T> {
  tabs: readonly { tab: T; label: string; sid?: string }[];
  held: ReadonlyMap<string, { tab: T }>; // the tab the list counts for each session
  pids: ReadonlyMap<string, number>; // the process here of each session
}

interface Closed<T> {
  at: number; // epoch ms, moved on while the turn of then goes on
  working: boolean; // that turn is not over
  label: string;
  before: ReadonlySet<T>; // the tabs that were open until then, it among them
  tab: T;
  pid: number | undefined;
}

export class ClosedTabs<T> {
  private readonly closed = new Map<string, Closed<T>>(); // by session id

  /** `tab` left the window; false when it is not known whose it was. `look` and `rows` are of the last refresh before that. */
  add(tab: T, look: TabLook<T>, rows: readonly SessionView[], nowMs: number): boolean {
    const known = look.tabs.find((t) => t.tab === tab);
    const sid = known?.sid ?? [...look.held].find(([, t]) => t.tab === tab)?.[0];
    if (!known || !sid) return false;
    const working = rows.some((v) => v.sessionId === sid && v.bucket === "working");
    this.closed.set(sid, { at: nowMs, working, label: known.label, before: new Set(look.tabs.map((t) => t.tab)), tab, pid: look.pids.get(sid) });
    return true;
  }

  /** Forgets those that are open again, and what is too old. */
  update(look: TabLook<T>, nowMs: number): void {
    for (const [sid, c] of this.closed) if (nowMs - c.at > KEEP_MS || isOpen(sid, c, look)) this.closed.delete(sid);
  }

  /** What is known of the row's tab; an ended session is listed only where the user wants to see those. */
  private of(v: SessionView): Closed<T> | undefined {
    return v.provider === "claude" && v.bucket !== "ended" ? this.closed.get(v.sessionId) : undefined;
  }

  /** `v` is the row of a closed tab. "working" without anything new, of one that was idle then, is word from before the close. */
  hides(v: SessionView): boolean {
    const c = this.of(v);
    if (!c) return false;
    return c.working ? v.bucket !== "working" : v.lastActivityMs <= c.at + SAME_MS;
  }

  /** `views`, one row a session, without those. */
  list(views: SessionView[], nowMs: number): SessionView[] {
    return views.filter((v) => {
      const hidden = this.hides(v);
      const c = this.of(v);
      if (c?.working) this.closed.set(v.sessionId, { ...c, at: nowMs, working: v.bucket === "working" }); // the end of its answer is no new activity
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
