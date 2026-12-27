/** Typing into the Claude Code tab that was just shown, shared by the typing sweep and the remote keystroke path. */
import { execFile } from "child_process";
import * as vscode from "vscode";
import { typeIntoPrompt, type TypeResult } from "../keystrokeTyping";
import { FOCUS_COMMAND, FOCUS_SETTLE_MS, focusCommandBlocker, typingLine, waitForActive } from "../promptFocus";
import { focusTabGroup, isClaudePanelTab, windowFocused } from "./editorTabs";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function activateEditorApp(): Promise<void> {
  return new Promise((res) => {
    execFile("osascript", ["-e", 'tell application "Visual Studio Code" to activate'], { timeout: 4000 }, () => res());
  });
}

/**
 * Claude Code's focus command, only while it can do nothing but focus the target panel's prompt input
 * (promptFocus.ts): the target Claude panel is the active editor, no text editor is active and no other
 * Claude panel is visible. Then, once a visible Claude sidebar's focus retries are over, the target's
 * group gets the keyboard focus back. Undefined once that ran, else why not.
 */
async function refocusPrompt(targetActive: () => boolean): Promise<string | undefined> {
  const group = vscode.window.tabGroups.activeTabGroup;
  const active = group.activeTab;
  const blocked = focusCommandBlocker({
    targetActive: targetActive(),
    claudePanel: active !== undefined && isClaudePanelTab(active),
    textEditor: vscode.window.activeTextEditor !== undefined,
    otherClaudePanels: vscode.window.tabGroups.all.filter((g) => g !== group && g.activeTab !== undefined && isClaudePanelTab(g.activeTab)).length,
  });
  if (blocked) return `${FOCUS_COMMAND} not run: ${blocked}`;
  try {
    await vscode.commands.executeCommand(FOCUS_COMMAND);
    await sleep(FOCUS_SETTLE_MS);
    if (!targetActive()) return `the session's tab is no longer active after ${FOCUS_COMMAND}`;
    await focusTabGroup(group);
  } catch (e) {
    return `${FOCUS_COMMAND} failed: ${String(e)}`;
  }
  return undefined;
}

export function promptTyper(log: (msg: string) => void) {
  /**
   * Type `text` + Enter into the session whose tab the caller just showed by its
   * index (tabFocus.ts): wait up to 1 s until it is the active tab of the active
   * group, (optionally bring VS Code forward,) then type in chunks
   * (keystrokeTyping.ts): before every chunk and before Enter this window must be
   * focused, the session's tab active, VS Code frontmost and the Claude prompt
   * input focused, else typing stops without Enter. When the first check finds the
   * focus elsewhere it waits for the prompt input for a bounded time: VS Code is
   * asked for its accessibility tree when no element is named, and Claude Code's
   * focus command runs once if that is safe (refocusPrompt). `alive` aborts
   * between steps. Each attempt logs its path
   * (promptFocus.ts). Shared by the typing sweep (activates VS Code, panel label
   * match) and the remote keystroke path (no activation, strict match).
   */
  return async function typeIntoFocusedSession(
    text: string,
    submitDelayMs: number | undefined,
    alive: () => boolean,
    opts: { activate: boolean; tabActive: () => boolean; label: string },
  ): Promise<TypeResult> {
    const done = (r: TypeResult): TypeResult => {
      log(typingLine(opts.label, r));
      return r;
    };
    if (!(await waitForActive(opts.tabActive))) {
      return done({ ok: false, reason: "tab-mismatch", detail: "the session's tab did not become the active tab within 1 s" });
    }
    if (opts.activate) {
      await activateEditorApp();
      await sleep(150);
    }
    await sleep(220);
    if (!alive()) return done({ ok: false, reason: "aborted", detail: "stopped" });
    const refocus = (): Promise<string | undefined> => refocusPrompt(opts.tabActive);
    return done(await typeIntoPrompt(text, { submitDelayMs: submitDelayMs ?? 150, alive, windowFocused, tabActive: opts.tabActive, refocus }));
  }

}
