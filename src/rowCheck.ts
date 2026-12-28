/**
 * rowCheck.ts - the panel's own check that every row it lists can be shown: with each
 * health beat it asks for every Claude row of this window where a click would lead
 * (openSession.ts `locate`, which shows nothing) and puts the counts, with those of
 * the clicks that were made (clickCheck.ts), into the window's health file. What needs
 * more than this window, rows without a process or tab and sessions without a row, a
 * monitor outside compares (panel/rows.json next to ~/.claude/sessions).
 *
 * No `vscode` import.
 */
import type { ClickCounts } from "./clickCheck";
import type { SessionView } from "./providers/types";

export interface RowCheckResult {
  rows: number; // this window's Claude rows
  byName: number; // of these, shown by the tab's name alone: VS Code's record does not name the session
  lost: string[]; // session ids of the rows nothing here can show
  clicks: ClickCounts;
}

/** `locate` for every row, with one look at the processes for all of them. */
export async function checkRows(
  rows: readonly SessionView[],
  locate: (v: SessionView) => Promise<{ kind: string; by?: string }>,
  clicks: Readonly<ClickCounts>,
): Promise<RowCheckResult> {
  const own = rows.filter((v) => v.provider === "claude" && v.bucket !== "ended");
  const targets = await Promise.all(own.map(locate));
  return {
    rows: own.length,
    byName: targets.filter((t) => t.by === "name").length,
    lost: own.filter((_, i) => targets[i].kind === "ask").map((v) => v.sessionId),
    clicks: { ...clicks },
  };
}
