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
  const update = (): void => {
    const open = new Set(groups.all.flatMap((g) => g.tabs.filter(isClaudePanelTab)));
    // VS Code makes new tab objects when a group is added or moved: those are known by their label.
    const gone = new Set([...seen].filter((t) => !open.has(t)).map((t) => t.label));
    seen = new Set([...open].filter((t) => t.isActive || seen.has(t) || gone.has(t.label)));
  };
  update();
  subscriptions.push(groups.onDidChangeTabs(update), groups.onDidChangeTabGroups(update));
  return () => seen.size;
}

/** A Claude Code editor tab (the anthropic.claude-code `claudeVSCodePanel` webview). */
export function isClaudePanelTab(tab: vscode.Tab): boolean {
  return tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("claudeVSCodePanel");
}
