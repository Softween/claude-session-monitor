// How long a VS Code window has gone unused. Pure: extension.ts feeds it the window state
// in a remote window, whose extension host runs on another computer than the keyboard, so
// the input idle time read there (nodeProbes, wakeTabs.ts) says nothing about its user.

/** What of vscode.WindowState tells that the window is in use. */
export interface WindowUse {
  focused: boolean;
  active?: boolean; // VS Code 1.89 and later: a click or key in the workbench within the last minute or so
}

/**
 * The focus counts as use on its own: `active` turns false while the user types in a
 * webview such as a Claude Code tab, whose keys VS Code does not count as activity.
 */
const inUse = (w: WindowUse): boolean => w.focused || w.active === true;

/** 0 while the window is in use, then the time since that ended; its creation counts as use, so nothing acts right after a reload. */
export class WindowIdle {
  private used: boolean;
  private lastUsedMs: number;

  constructor(
    private readonly state: () => WindowUse,
    private readonly now: () => number, // epoch ms
  ) {
    this.used = inUse(state());
    this.lastUsedMs = now();
  }

  /** Call on every change of the window state: the end of its use is timed here. */
  observe(): void {
    const used = inUse(this.state());
    if (used || this.used) this.lastUsedMs = this.now();
    this.used = used;
  }

  idleMs(): number {
    this.observe();
    return this.now() - this.lastUsedMs;
  }
}
