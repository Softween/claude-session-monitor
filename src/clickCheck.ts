/**
 * clickCheck.ts - whether a click on a row brought its session to the front. Claude
 * Code and VS Code change under this extension, and a command that no longer shows a
 * tab does not fail, it just does nothing: so each click is looked at once it is
 * done, and the counts go into the window's health file (health.ts `rowCheck`),
 * where a monitor can see them.
 *
 * VS Code's record of what a tab holds can be a minute old, so the tab is looked at
 * again before the click counts. A front tab the user chose meanwhile, one whose
 * session is not known, and one whose conversation was cleared after the click showed
 * it (the tab goes on as a new session) count for nothing unless the name is right.
 *
 * No `vscode` import: features/openSession.ts injects the editor side.
 */

/** The tab in front: `sid` the session it is known to hold, `named` it carries the clicked session's name. */
export interface FrontTab {
  tab: unknown;
  claude: boolean; // a Claude Code tab
  sid?: string;
  named: boolean;
}

export interface ClickDeps {
  sidOf(tab: unknown): string | undefined; // what that tab is known to hold now; undefined too once it is closed
  startedMs(sid: string): number | undefined; // when that session began, epoch ms; undefined: nobody wrote in it yet
  sleep(ms: number): Promise<void>;
  now(): number; // epoch ms
  log(msg: string): void;
}

export interface ClickCounts {
  right: number;
  wrong: number;
  last?: { sid: string; ts: number }; // the last wrong one, epoch seconds
}

const LOOK_EVERY_MS = 250;
export const LOOK_FOR_MS = 15_000; // a busy computer takes seconds to show a tab
export const RECHECK_MS = 90_000; // VS Code writes its record at least once a minute

export class ClickCheck {
  readonly counts: ClickCounts = { right: 0, wrong: 0 };
  private latest = 0;

  constructor(private readonly deps: ClickDeps) {}

  /** Watches the tab in front (`front()`, undefined: none, or the window runs another build) after a click on `sid`; `before` was in front when it was clicked. */
  async watch(sid: string, before: FrontTab | undefined, front: () => FrontTab | undefined): Promise<void> {
    const click = ++this.latest;
    const clickedMs = this.deps.now();
    let now: FrontTab | undefined;
    for (let waited = 0; waited < LOOK_FOR_MS && now?.sid !== sid; waited += LOOK_EVERY_MS) {
      await this.deps.sleep(LOOK_EVERY_MS);
      if (click !== this.latest) return; // clicked on: the user did not wait for this one
      now = front();
      if (now && now.sid === undefined && now.named && now.tab !== before?.tab) return void this.counts.right++;
    }
    if (!now) return;
    if (now.tab === before?.tab && now.sid !== sid) {
      if (now.sid !== undefined || !now.claude) this.wrong(sid, "the tab in front did not change");
      return;
    }
    if (now.sid === undefined) return;
    await this.deps.sleep(RECHECK_MS);
    const holds = this.deps.sidOf(now.tab);
    if (holds === sid) this.counts.right++;
    else if (holds && now.sid === sid && (this.deps.startedMs(holds) ?? Infinity) > clickedMs) return; // cleared since
    else if (holds) this.wrong(sid, `the tab in front holds ${holds.slice(0, 8)}`);
  }

  private wrong(sid: string, why: string): void {
    this.counts.wrong++;
    this.counts.last = { sid, ts: Math.floor(this.deps.now() / 1000) };
    this.deps.log(`click: ${sid.slice(0, 8)} was not shown: ${why}`);
  }
}
