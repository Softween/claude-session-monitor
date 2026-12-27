/** The Claude Code tabs of this window. */
import * as vscode from "vscode";

/**
 * Counts this window's Claude Code tabs whose page is loaded. VS Code does not tell,
 * but a page loads when its tab is first shown and stays until the tab closes: the
 * tabs seen in front since the window started. (A running session says less: it can
 * end, or be stopped, while the page keeps its memory.)
 */
export function loadedClaudeTabs(subscriptions: { dispose(): unknown }[]): () => number {
  const groups = vscode.window.tabGroups;
  let seen = new Set<vscode.Tab>();
  const update = (closed: readonly vscode.Tab[]): void => {
    const open = new Set(groups.all.flatMap((g) => g.tabs.filter(isClaudePanelTab)));
    // VS Code makes new tab objects when a group is added or moved: each lost one is known again by its label, once.
    const lost = [...seen].filter((t) => !open.has(t) && !closed.includes(t)).map((t) => t.label);
    const known = (t: vscode.Tab): boolean => lost.includes(t.label) && lost.splice(lost.indexOf(t.label), 1).length > 0;
    seen = new Set([...open].filter((t) => seen.has(t) || known(t) || t.isActive));
  };
  update([]);
  subscriptions.push(groups.onDidChangeTabs((e) => update(e.closed)), groups.onDidChangeTabGroups(() => update([])));
  return () => seen.size;
}

/** A Claude Code editor tab (the anthropic.claude-code `claudeVSCodePanel` webview). */
export function isClaudePanelTab(tab: vscode.Tab): boolean {
  return tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("claudeVSCodePanel");
}
