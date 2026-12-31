/**
 * The editor's tabs as the features use them: which tab shows a session, and
 * showing a tab by its index (tabFocus.ts), never by stepping through the others.
 */
import * as vscode from "vscode";
import { EditorRecord, TabSessions } from "../editorRecord";
import type { SessionView } from "../providers/types";
import { focusGroupBySlot, revealTabByIndex, type TabFocusDeps } from "../tabFocus";
import { pickUniqueLabel } from "../terminalMatch";

/** The editor side of tabFocus.ts. */
const TAB_FOCUS: TabFocusDeps<vscode.TabGroup> = {
  run: (command, ...args) => vscode.commands.executeCommand(command, ...args),
  activeGroup: () => vscode.window.tabGroups.activeTabGroup,
};

/** True when this VS Code window has OS focus: VS Code is the frontmost app and this is its focused window. */
export function windowFocused(): boolean {
  return vscode.window.state?.focused === true;
}

/** Every cleaned title candidate for `v`, falling back to just its title. */
export function matchCandidates(v: SessionView): string[] {
  return v.matchLabels?.length ? v.matchLabels : [v.title];
}

/** Answer of a remote command whose session has no tab (or several same-titled ones) in this window. */
export const NO_TAB_MESSAGE = "no tab for this session in this window";

export interface TabHit {
  gi: number;
  ti: number;
  active: boolean; // the active tab of the active group
}

/**
 * The session's tab in this window for the remote paths: the one tab whose label
 * strictly matches a title candidate, its truncated form included
 * (labelsMatchStrict via pickUniqueLabel), or null when none matches, several
 * do, or the label matches one of the `rivals` (other sessions' titles) too.
 */
export function findSessionTab(v: SessionView, rivals: string[]): TabHit | null {
  const tabs: Array<TabHit & { label: string }> = [];
  vscode.window.tabGroups.all.forEach((g, gi) =>
    g.tabs.forEach((t, ti) => tabs.push({ gi, ti, label: t.label, active: g.isActive && t.isActive })),
  );
  const k = pickUniqueLabel(tabs.map((t) => t.label), matchCandidates(v), rivals);
  return k >= 0 ? tabs[k] : null;
}

/**
 * Make tab `ti` of editor group `gi` (tabGroups.all order) the active editor, by its
 * index in the group focused by its screen slot (tabFocus.ts); returns the action
 * taken (tabs-debug.json). Throws when the group or tab is gone or cannot be focused.
 */
export async function focusTab(gi: number, ti: number): Promise<string> {
  const group = vscode.window.tabGroups.all[gi];
  if (!group) throw new Error(`editor group ${gi} is gone`);
  await revealTabByIndex(group, ti, TAB_FOCUS);
  return `openEditorAtIndex ${ti} in editor group ${group.viewColumn}`;
}

/** Each editor group's active tab and the active group, taken before a tab wake (wakeTabs.ts). */
export interface TabMemo {
  group: vscode.TabGroup;
  actives: Array<[vscode.TabGroup, vscode.Tab | undefined]>;
}

export function snapshotTabs(): TabMemo {
  const groups = vscode.window.tabGroups;
  return {
    group: groups.activeTabGroup,
    actives: groups.all.map((g): [vscode.TabGroup, vscode.Tab | undefined] => [g, g.activeTab]),
  };
}

/** Make every remembered tab its group's active tab again, then focus the remembered group (by index and screen slot, tabFocus.ts). */
export async function restoreTabs(memo: TabMemo): Promise<void> {
  const all = vscode.window.tabGroups.all;
  for (const [g, tab] of memo.actives) {
    const ti = tab ? g.tabs.indexOf(tab) : -1;
    if (all.includes(g) && ti >= 0 && g.activeTab !== tab) await revealTabByIndex(g, ti, TAB_FOCUS);
  }
  if (all.includes(memo.group) && vscode.window.tabGroups.activeTabGroup !== memo.group) {
    await focusGroupBySlot(memo.group, TAB_FOCUS);
  }
}

/**
 * Make `tab` its group's active tab and focus the group (continuity.ts), by its index
 * in the group focused by its screen slot (tabFocus.ts), so a tab past the ninth is
 * reached without showing the tabs before it.
 */
export async function revealTab(group: vscode.TabGroup, tab: vscode.Tab): Promise<void> {
  const ti = group.tabs.indexOf(tab);
  if (ti < 0) return; // closed meanwhile
  await revealTabByIndex(group, ti, TAB_FOCUS);
}

/** Focus `group` by its screen slot (viewColumn); throws unless it became the active group. */
export function focusTabGroup(group: vscode.TabGroup): Promise<void> {
  return focusGroupBySlot(group, TAB_FOCUS);
}

/**
 * Counts this window's Claude Code tabs whose page is loaded. VS Code does not tell,
 * but a page loads when its tab is first shown and stays until the tab closes: the
 * tabs seen in front since the window started. (A running session says less: it can
 * end, or be stopped, while the page keeps its memory.) `kept` outlives this build, so the next one goes on from it.
 */
export function loadedClaudeTabs(subscriptions: { dispose(): unknown }[], kept: { loadedTabs?: Set<vscode.Tab> } = {}): () => number {
  const groups = vscode.window.tabGroups;
  let seen = kept.loadedTabs ?? new Set<vscode.Tab>();
  const update = (closed: readonly vscode.Tab[]): void => {
    const open = new Set(groups.all.flatMap((g) => g.tabs.filter(isClaudePanelTab)));
    // VS Code makes new tab objects when a group is added or moved: each lost one is known again by its label, once.
    const lost = [...seen].filter((t) => !open.has(t) && !closed.includes(t)).map((t) => t.label);
    const known = (t: vscode.Tab): boolean => lost.includes(t.label) && lost.splice(lost.indexOf(t.label), 1).length > 0;
    kept.loadedTabs = seen = new Set([...open].filter((t) => seen.has(t) || known(t) || t.isActive));
  };
  update([]);
  subscriptions.push(groups.onDidChangeTabs((e) => update(e.closed)), groups.onDidChangeTabGroups(() => update([])));
  return () => seen.size;
}

/** An open Claude Code tab; `sid`: the session it holds, where VS Code's record tells (editorRecord.ts). */
export interface ClaudeTab {
  tab: vscode.Tab;
  label: string;
  sid?: string;
}

/** This window's Claude Code tabs in screen order. */
function openClaudeTabs(): { tab: vscode.Tab; label: string }[] {
  const groups = [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);
  return groups.flatMap((g) => g.tabs.filter(isClaudePanelTab).map((tab) => ({ tab, label: tab.label })));
}

/** The same with the session each holds. */
export function claudeTabs(sessions: TabSessions<vscode.Tab>): ClaudeTab[] {
  const tabs = openClaudeTabs();
  const sids = sessions.of(tabs);
  return tabs.map((t, i) => ({ ...t, sid: sids[i] }));
}

/** What VS Code recorded in `file` (state.vscdb) of the sessions in this window's tabs. */
export function tabSessions(file: string | undefined, subscriptions: { dispose(): unknown }[]): TabSessions<vscode.Tab> {
  const sessions = new TabSessions<vscode.Tab>(new EditorRecord(file));
  const note = (): void => sessions.note(openClaudeTabs());
  subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(note), vscode.window.tabGroups.onDidChangeTabGroups(note));
  return sessions;
}

/** A Claude Code editor tab (the anthropic.claude-code `claudeVSCodePanel` webview). */
export function isClaudePanelTab(tab: vscode.Tab): boolean {
  return tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("claudeVSCodePanel");
}
