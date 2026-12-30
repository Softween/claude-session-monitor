/**
 * Closing the tab of a session: the one this window has of it, and the tabs remote-tab asks this Mac's windows to
 * close (remoteTabs.ts CLOSE_DIR). A tab goes only by the session VS Code recorded for it (editorRecord.ts), never by
 * its name, but also while it is in front and in use: a person asked for it.
 */
import * as vscode from "vscode";
import type { TabSessions } from "../editorRecord";
import { claudeTabs } from "../kernel/editorTabs";
import type { Feature, Kernel } from "../kernel/features";
import { dropCloseRequest, readCloseRequests, type CloseRequest } from "../remoteTabs";
import { readLiveSessions } from "../wakeTabs";

export interface SessionCloserDeps {
  tabSessions: TabSessions<vscode.Tab>;
}

export interface SessionCloser extends Feature<unknown> {
  closeTab(sid: string): Promise<boolean>; // false: no tab of this window is known to be the session's, or it stayed open
}

export function sessionCloser(kernel: Kernel, deps: SessionCloserDeps): SessionCloser {
  const { log } = kernel;
  let serving = false;

  function tabsOf(sid: string): vscode.Tab[] {
    const own = claudeTabs(deps.tabSessions).filter((t) => t.sid === sid);
    return deps.tabSessions.settled ? own.map((t) => t.tab) : []; // asked after claudeTabs(), which reads the record
  }

  async function closeTab(sid: string): Promise<boolean> {
    const tabs = tabsOf(sid);
    try {
      return tabs.length > 0 && (await vscode.window.tabGroups.close(tabs, true));
    } catch (e) {
      log(`close tab ${sid.slice(0, 8)}: ${String(e)}`);
      return false;
    }
  }

  /** Only the window with the tab acts and removes the file; while its record is not settled it looks again at the next refresh. */
  async function serve({ sid, force }: CloseRequest): Promise<void> {
    if (!tabsOf(sid).length) return;
    const again = !force && readLiveSessions().some((s) => s.sessionId === sid && s.status === "busy");
    if (!again && !(await closeTab(sid))) return;
    log(`close asked by remote-tab ${sid.slice(0, 8)}: ${again ? "kept, it works again" : "closed"}`);
    await dropCloseRequest(sid);
  }

  return {
    name: "session closer",
    async refresh() {
      if (serving) return;
      serving = true;
      try {
        for (const request of await readCloseRequests(Date.now() / 1000)) await serve(request);
      } finally {
        serving = false;
      }
    },
    closeTab,
  };
}
