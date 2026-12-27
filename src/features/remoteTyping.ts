/**
 * How a remote command's text reaches a session of this window: into its terminal,
 * by keystroke into its Claude Code tab, or as the first message of a new tab.
 */
import * as vscode from "vscode";
import { CLAUDE_CODE_ID, type AutomationGate } from "../automationGate";
import { MONITOR_DIR } from "../core";
import { NO_TAB_MESSAGE, findSessionTab, focusTab, isClaudePanelTab, matchCandidates, windowFocused } from "../kernel/editorTabs";
import type { SessionTerminals } from "../kernel/sessionTerminals";
import { nothingTyped, type TypeResult } from "../keystrokeTyping";
import type { SessionView } from "../providers/types";
import { TYPED_REASON, remoteFlag, type FleetCommand, type PathAttempt } from "../remoteBridge";
import { TIMED_OUT, canStart } from "../remoteForward";
import { sanitizeRemoteLine } from "../remoteInput";
import type { NewTabDeps } from "../remoteNewTab";
import { OPEN_COMMAND, ownSessions, readLiveSessions, readParentPids } from "../wakeTabs";
import type { remoteFolders } from "./remoteFolders";

export interface RemoteTypingDeps {
  terminals: SessionTerminals;
  gate(): Pick<AutomationGate, "blocker" | "signal">;
  sweeping(): boolean; // a typing sweep is running
  disposed(): boolean;
  rivalLabels(v: SessionView): string[]; // title candidates of every other listed session
  /** Types `text` + Enter into the tab just shown, with the checks the typing sweep uses. */
  typeIntoFocused(
    text: string,
    submitDelayMs: number | undefined,
    alive: () => boolean,
    opts: { activate: boolean; tabActive: () => boolean; label: string },
  ): Promise<TypeResult>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function remoteTyping(deps: RemoteTypingDeps, folders: ReturnType<typeof remoteFolders>) {
  /**
   * Remote path (b): type `text` + Enter into the session's Claude Code tab. Only
   * when typing is allowed (`remote.typeFallback`), the session's tab is this
   * window's one tab matching its title (labelsMatchStrict, truncated labels
   * included, no other listed session matching it), and this window is focused,
   * i.e. VS Code is already frontmost (it is never activated), and the automation gate lets
   * remote typing through. The tab is then shown by its index and re-verified, and the
   * typing osascript checks the frontmost app itself. Never prompts. `skip` = nothing
   * was typed; only a failed keystroke is final. Nothing starts once `stop` aborted
   * or with less than 10 s left before the command's `deadline`.
   */
  async function typeIntoSession(v: SessionView, text: string, stop?: AbortSignal, deadline?: number): Promise<PathAttempt> {
    const skip = (reason: string, detail?: string): PathAttempt => ({ ok: false, skip: true, reason, detail });
    if (!remoteFlag("remote.typeFallback")) return skip("typing disabled (remote.typeFallback is off)");
    const held = deps.gate().blocker("remoteTyping");
    if (held) return skip(`typing disabled (${held})`);
    if (process.platform !== "darwin") return skip("keystrokes need macOS");
    if (v.provider !== "claude" || !v.capabilities.bulkInput) return skip("this session has no typable Claude input");
    if (deps.sweeping()) return skip("a typing sweep is running");
    const rivals = deps.rivalLabels(v);
    const tab = findSessionTab(v, rivals);
    if (!tab) return skip(NO_TAB_MESSAGE);
    if (!windowFocused()) return skip(TYPED_REASON["not-frontmost"], "this VS Code window is not focused");
    const s = sanitizeRemoteLine(text);
    if (!s.ok) return { ok: false, skip: false, reason: s.reason };
    if (stop?.aborted || !canStart(deadline)) return { ok: false, skip: false, reason: TIMED_OUT };
    const signal = deps.gate().signal("remoteTyping");
    await focusTab(tab.gi, tab.ti); // also when active: showing it moves the keyboard focus into the tab
    const r = await deps.typeIntoFocused(s.line, undefined, () => !deps.disposed() && !deps.sweeping() && !signal.aborted && !stop?.aborted, {
      activate: false,
      tabActive: () => findSessionTab(v, rivals)?.active === true,
      label: `remote ${v.key}`,
    });
    if (r.ok) return { ok: true };
    // Only a failed keystroke or typing stopped midway is final: every other reason typed nothing.
    return { ok: false, skip: nothingTyped(r.reason), reason: TYPED_REASON[r.reason] ?? r.reason, detail: r.detail };
  }

  /**
   * Why a remote newSession cannot open in a Claude Code tab of this window
   * (remoteNewTab.ts) and runs in a terminal instead, or undefined. A tab starts
   * in the window's workspace folder, so that must be the session's folder; a
   * first message needs Enter pressed by keystroke, so the typing rules must
   * let it through right now.
   */
  function newTabBlocker(cmd: FleetCommand): string | undefined {
    if (!vscode.extensions.getExtension(CLAUDE_CODE_ID)) return "Claude Code is not installed";
    const own = folders.own();
    if (own.length !== 1 || own[0] !== cmd.cwd) return "the folder is not this window's one workspace folder";
    if (typeof cmd.text !== "string" || cmd.text === "") return undefined;
    if (process.platform !== "darwin") return "keystrokes need macOS";
    if (!remoteFlag("remote.typeFallback")) return "typing disabled (remote.typeFallback is off)";
    const held = deps.gate().blocker("remoteTyping");
    if (held) return `typing disabled (${held})`;
    if (deps.sweeping()) return "a typing sweep is running";
    if (!windowFocused()) return "this VS Code window is not focused";
    return undefined;
  }

  /** remoteNewTab.ts's deps: Claude Code's open command, this host's Claude processes, Enter by keystroke into the new tab. */
  function newTabDeps(stop: AbortSignal): NewTabDeps {
    let tab: vscode.Tab | undefined;
    const claudeTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isClaudePanelTab));
    const where = (): { gi: number; ti: number } | undefined => {
      const groups = vscode.window.tabGroups.all;
      for (let gi = 0; gi < groups.length; gi++) {
        const ti = tab ? groups[gi].tabs.indexOf(tab) : -1;
        if (ti >= 0) return { gi, ti };
      }
      return undefined;
    };
    return {
      allowed: () => folders.allowed(true),
      ownSessions: async () => {
        const parents = await readParentPids();
        return parents && ownSessions(readLiveSessions(), parents, process.pid);
      },
      open: async (prompt) => {
        const before = new Set(claudeTabs());
        // Claude Code's own new-tab request: an editor tab whatever the preferred location, the prompt only fills the input.
        await vscode.commands.executeCommand(OPEN_COMMAND, undefined, prompt, undefined, undefined, undefined, { programmatic: "pin-to-panel" });
        for (let i = 0; i < 10 && !tab; i++) {
          tab = claudeTabs().find((t) => !before.has(t));
          if (!tab) await sleep(300);
        }
      },
      pressEnter: async () => {
        const at = where();
        if (!at) return tab ? "the new tab was closed" : "the new tab was not found";
        if (!windowFocused()) return TYPED_REASON["not-frontmost"];
        const signal = deps.gate().signal("remoteTyping");
        await focusTab(at.gi, at.ti);
        const r = await deps.typeIntoFocused("", 0, () => !deps.disposed() && !deps.sweeping() && !signal.aborted && !stop.aborted, {
          activate: false,
          tabActive: () => vscode.window.tabGroups.activeTabGroup.activeTab === tab,
          label: "remote newSession tab",
        });
        return r.ok ? undefined : (TYPED_REASON[r.reason] ?? r.reason);
      },
      monitorDir: MONITOR_DIR,
      sleep,
    };
  }

  /**
   * Remote path (a): write `text` + Return straight into the VS Code terminal
   * that hosts the session (process-tree match first, else the one terminal
   * named exactly like the session, else the live terminal this window resumed
   * it in, whose hook record may have no pid). No `show()`, no focus change: the
   * user keeps working where they are. `skip` when no terminal here is the
   * session's; the text must pass sanitizeRemoteLine before it is written.
   */
  async function sendToSessionTerminal(v: SessionView, text: string, stop?: AbortSignal): Promise<PathAttempt> {
    if (v.provider !== "claude" || !v.capabilities.bulkInput) {
      return { ok: false, skip: true, reason: "this session has no typable Claude input" };
    }
    let term: vscode.Terminal | undefined;
    try {
      term = await deps.terminals.find(v, matchCandidates(v), deps.rivalLabels(v));
    } catch (e) {
      return { ok: false, skip: true, reason: "terminal lookup failed", detail: String(e) };
    }
    if (!term) return { ok: false, skip: true, reason: "no terminal for this session in this window" };
    const s = sanitizeRemoteLine(text);
    if (!s.ok) return { ok: false, skip: false, reason: s.reason };
    if (stop?.aborted) return { ok: false, skip: false, reason: TIMED_OUT };
    try {
      term.sendText(s.line + "\r", false);
      return { ok: true };
    } catch (e) {
      return { ok: false, skip: false, reason: "terminal write failed", detail: String(e) };
    }
  }

  return { typeIntoSession, newTabBlocker, newTabDeps, sendToSessionTerminal };
}
