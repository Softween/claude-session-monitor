/** The commands on one session or on the list: open, resume, copy, kill, remove, clear the ended ones, and the tab dump. */
import * as fs from "fs";
import * as vscode from "vscode";
import { MONITOR_DIR, cleanupEndedMonitorFiles, readHookStatuses } from "../core";
import type { Dismissals } from "../dismissals";
import { writePrivateTextAtomic } from "../kernel/privateFiles";
import type { Commands } from "../kernel/router";
import type { SessionTerminals } from "../kernel/sessionTerminals";
import { CODEX_MONITOR_DIR, readCodexHookStatuses } from "../providers/codex";
import { sessionKey, type SessionView } from "../providers/types";
import { NEEDS_YOU, groupOf, truncate } from "../view";
import { asView, type SessionOpener } from "./openSession";

export interface SessionCommandDeps {
  rows(): SessionView[]; // this Mac's sessions
  opener: SessionOpener;
  terminals: SessionTerminals;
  dismissals: Dismissals;
  closeTab(sid: string): Promise<boolean>; // the session's tab in this window
  forgetCollected(): void; // the next refresh reads every session anew
  refresh(): void;
}

function dumpTabsTo(file: string): number {
  const dbg: any = { ts: new Date().toISOString(), groups: [] };
  vscode.window.tabGroups.all.forEach((g, gi) => {
    dbg.groups.push({
      groupIndex: gi,
      active: g.isActive,
      tabs: g.tabs.map((t, ti) => ({
        i: ti,
        label: t.label,
        active: t.isActive,
        kind: (t.input && (t.input as any).constructor && (t.input as any).constructor.name) || typeof t.input,
        viewType: (t.input as any)?.viewType,
      })),
    });
  });
  try {
    writePrivateTextAtomic(file, JSON.stringify(dbg, null, 2));
  } catch {
    /* ignore */
  }
  return dbg.groups.reduce((n: number, g: any) => n + g.tabs.length, 0);
}

export function sessionCommands(deps: SessionCommandDeps): Commands {
  const { rows, opener, terminals, dismissals } = deps;
  let focusCursor = "";
  return {
    "claudeSessionMonitor.openTranscript": (arg?: SessionView) => opener.openTranscript(arg),
    "claudeSessionMonitor.openSession": (arg?: SessionView) => {
      const v = asView(arg);
      if (v) void opener.jumpToSession(v);
    },
    "claudeSessionMonitor.resumeSession": (v?: SessionView) => {
      const session = asView(v);
      if (session) opener.resumeInTerminal(session);
    },
    "claudeSessionMonitor.focusNextNeedsYou": () => {
      const order: Record<string, number> = { limited: 0, waiting: 1, done: 2 };
      const cand = rows()
        .filter((v) => NEEDS_YOU.includes(groupOf(v)))
        .sort(
          (a, b) =>
            (order[groupOf(a)] ?? 9) - (order[groupOf(b)] ?? 9) || a.lastActivityMs - b.lastActivityMs,
        );
      if (!cand.length) {
        vscode.window.setStatusBarMessage("Agent Sessions: nothing needs you 🎉", 3000);
        return;
      }
      const idx = cand.findIndex((v) => v.key === focusCursor);
      const next = cand[(idx + 1) % cand.length];
      focusCursor = next.key;
      void opener.jumpToSession(next);
    },
    "claudeSessionMonitor.copySessionId": (arg?: SessionView) => {
      const v = asView(arg);
      if (!v) return;
      vscode.env.clipboard.writeText(v.sessionId);
      vscode.window.setStatusBarMessage(`Copied session id ${v.sessionId.slice(0, 8)}…`, 3000);
    },
    "claudeSessionMonitor.revealCwd": (arg?: SessionView) => {
      const v = asView(arg);
      if (!v?.cwd) {
        vscode.window.showWarningMessage("No working folder known for this session.");
        return;
      }
      vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(v.cwd));
    },
    "claudeSessionMonitor.killProcess": async (arg?: SessionView) => {
      const ref = asView(arg);
      const v = ref ? rows().find((session) => session.key === ref.key) : undefined;
      if (!v?.pid || !v.capabilities.kill) {
        vscode.window.showWarningMessage("No process id known for this session.");
        return;
      }
      const pick = await vscode.window.showWarningMessage(
        `Send SIGTERM to "${truncate(v.title, 40)}" (pid ${v.pid})${v.provider === "claude" ? " and close its tab" : ""}?`,
        { modal: true },
        "Kill",
      );
      if (pick !== "Kill") return;
      if (!(await terminals.verifyKillTarget(v))) {
        vscode.window.showWarningMessage(
          "The recorded process has exited or no longer matches this session provider; nothing was killed.",
        );
        return;
      }
      try {
        process.kill(v.pid, "SIGTERM");
        vscode.window.showInformationMessage(`Sent SIGTERM to pid ${v.pid}.`);
        if (v.provider === "claude") await deps.closeTab(v.sessionId); // it would keep the row
      } catch (e) {
        vscode.window.showErrorMessage("Kill failed: " + String(e));
      }
      deps.refresh();
    },
    "claudeSessionMonitor.clearEnded": async () => {
      const now = Date.now() / 1000;
      const dismissedAt = Date.now();
      const ended = rows().filter((v) => groupOf(v) === "ended").map((v) => v.key);
      // Ended rows are normally hidden before they reach the list. Capture
      // their provider-scoped identities before deleting the lifecycle files,
      // otherwise transcript/app-server fallback can resurrect them as unknown
      // immediately (or after a VS Code reload).
      for (const [sessionId, status] of await readHookStatuses()) {
        if (status.state === "ended") {
          ended.push(sessionKey("claude", sessionId));
        }
      }
      for (const [sessionId, status] of readCodexHookStatuses()) {
        if (status.state === "ended") {
          ended.push(sessionKey("codex", sessionId));
        }
      }
      try {
        await dismissals.dismiss(ended, dismissedAt);
      } catch {
        vscode.window.showErrorMessage(
          "Agent Sessions: could not persist the cleared-session state; no status files were removed.",
        );
        return;
      }
      const removed =
        cleanupEndedMonitorFiles(now) + cleanupEndedMonitorFiles(now, 12 * 3600 * 1000, CODEX_MONITOR_DIR);
      vscode.window.showInformationMessage(`Agent Sessions: cleared ${removed} ended status file(s).`);
      deps.forgetCollected();
      deps.refresh();
    },
    "claudeSessionMonitor.removeSession": async (arg?: SessionView) => {
      const ref = asView(arg);
      const v = ref ? rows().find((session) => session.key === ref.key) : undefined;
      if (!v) return;
      try {
        await dismissals.dismiss([v.key], Date.now());
      } catch {
        vscode.window.showErrorMessage(
          "Agent Sessions: could not persist the removed-session state; the session was kept.",
        );
        return;
      }
      try {
        const dir = v.provider === "codex" ? CODEX_MONITOR_DIR : MONITOR_DIR;
        fs.unlinkSync(`${dir}/${v.sessionId}.json`);
      } catch {
        /* may not exist */
      }
      deps.refresh();
    },
    "claudeSessionMonitor.dumpTabs": () => {
      const total = dumpTabsTo(`${MONITOR_DIR}/tabs-debug.json`);
      vscode.window.showInformationMessage(
        `Agent Sessions: wrote ${total} tabs to ~/.claude/session-monitor/tabs-debug.json`,
      );
    },
  };
}
