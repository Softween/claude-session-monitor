/**
 * clickCheck.ts - whether a click on a row brought its session to the front. Claude
 * Code and VS Code change under this extension, and a command that no longer shows a
 * tab does not fail, it just does nothing: so each click is looked at once it is
 * done, and the counts go into the window's health file (health.ts `rowCheck`),
 * where a monitor can see them.
 *
 * VS Code's record of what a tab holds can be a minute old, so a tab that seems to
 * hold another session is looked at again before it counts. A front tab the user
 * chose meanwhile counts for nothing.
 *
 * No `vscode` import: features/openSession.ts injects the editor side.
 */

/** The tab in front: `sid` the session it is known to hold, `named` it carries the clicked session's name. */
export interface FrontTab {
  tab: unknown;
  sid?: string;
  named: boolean;
}

export interface ClickDeps {
  sidOf(tab: unknown): string | undefined; // what that tab is known to hold now; undefined too once it is closed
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

  /** Watches the tab in front (`front()`, undefined: no Claude Code tab) after a click on `sid`; `before` was in front when it was clicked. */
  async watch(sid: string, before: FrontTab | undefined, front: () => FrontTab | undefined): Promise<void> {
    const click = ++this.latest;
    let now: FrontTab | undefined;
    for (let waited = 0; waited < LOOK_FOR_MS; waited += LOOK_EVERY_MS) {
      await this.deps.sleep(LOOK_EVERY_MS);
      if (click !== this.latest) return; // clicked on: the user did not wait for this one
      now = front();
      if (now && (now.sid === sid || (now.sid === undefined && now.named))) {
        this.counts.right++;
        return;
      }
    }
    if (now?.tab === before?.tab) return this.wrong(sid, "the tab in front did not change");
    if (!now?.sid) return; // the user went elsewhere, or a tab whose session is not known
    await this.deps.sleep(RECHECK_MS);
    const holds = this.deps.sidOf(now.tab);
    if (holds === sid) this.counts.right++;
    else if (holds) this.wrong(sid, `the tab in front holds ${holds.slice(0, 8)}`);
  }

  private wrong(sid: string, why: string): void {
    this.counts.wrong++;
    this.counts.last = { sid, ts: Math.floor(this.deps.now() / 1000) };
    this.deps.log(`click: ${sid.slice(0, 8)} was not shown: ${why}`);
  }
}
