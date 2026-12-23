/**
 * finishedTabs.ts - the two things this window adds to the continuity daemon's choice of finished tabs to close
 * (continuity.ts): when the user last looked at each Claude Code tab, and whether a tab the daemon names may go.
 *
 * Looked at: the tab was the active one of the focused window for 5 s while somebody was at the computer. Only the
 * newest such time per tab label is kept, in the heartbeat, for 7 days.
 *
 * No `vscode` import: continuity.ts passes the tabs in.
 */
import type { TabRef } from "./continuity";
import type { LiveSession } from "./wakeTabs";

export const DWELL_MS = 5_000;
const VIEW_KEEP_S = 7 * 24 * 3600;
const MAX_VIEWS = 200;
const UNTITLED = "Claude Code"; // the tab label of a session without a title

/** The newest look at each Claude Code tab, by label. */
export class ViewLog {
  private views = new Map<string, number>(); // label -> epoch seconds
  private label: string | undefined; // the tab in front now
  private sinceMs = 0;

  /** The views of a heartbeat this window wrote before; anything malformed is left out. */
  load(raw: unknown): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const ok = Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));
    this.views = new Map(ok);
  }

  /** Each refresh: the Claude Code tab in front of the user, undefined when there is none or the window is not focused. */
  track(label: string | undefined, nowMs: number): void {
    if (label === this.label) return;
    this.label = label;
    this.sinceMs = nowMs;
  }

  /** The same Claude Code tab has been in front for DWELL_MS. */
  dwelling(nowMs: number): boolean {
    return this.label !== undefined && nowMs - this.sinceMs >= DWELL_MS;
  }

  /** The user is looking at the tab in front now. */
  mark(nowMs: number): void {
    if (this.label === undefined) return;
    const now = Math.floor(nowMs / 1000);
    const rest = [...this.views].filter(([l, ts]) => l !== this.label && now - ts < VIEW_KEEP_S);
    this.views = new Map([...rest, [this.label, now] as const].slice(-MAX_VIEWS));
  }

  toJSON(): Record<string, number> {
    return Object.fromEntries(this.views);
  }
}

export type ClosePlan<G, T> = { kind: "close"; ref: TabRef<G, T> } | { kind: "no-tab" | "kept"; detail: string };

/**
 * Whether the tab titled `title` may be closed right now: exactly one Claude Code tab carries the title, it is not
 * the one its group shows, and its session (`live`, undefined when no process runs) is idle.
 */
export function closePlan<G, T>(tabs: ReadonlyArray<TabRef<G, T>>, title: string, live: LiveSession | undefined): ClosePlan<G, T> {
  const matching = tabs.filter((t) => t.claude && t.label === title);
  if (!matching.length) return { kind: "no-tab", detail: "" };
  if (title === UNTITLED || matching.length > 1) return { kind: "kept", detail: "ambiguous title" };
  if (matching[0].active) return { kind: "kept", detail: "tab is showing" };
  if (live && live.status !== "idle") return { kind: "kept", detail: `session is ${live.status ?? "of unknown status"}` };
  return { kind: "close", ref: matching[0] };
}
