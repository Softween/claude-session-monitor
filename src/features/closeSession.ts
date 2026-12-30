/**
 * Closing a session together with its tab: one of another Mac from its row, and the tabs remote-tab asks this Mac's
 * windows to close (remoteTabs.ts CLOSE_DIR). A tab goes only by the session VS Code recorded for it (editorRecord.ts), never by
 * its name, but also while it is in front and in use: a person asked for it.
 */
import * as vscode from "vscode";
import type { Dismissals } from "../dismissals";
import type { TabSessions } from "../editorRecord";
import { claudeTabs } from "../kernel/editorTabs";
import type { Feature, Kernel } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { closeOnMac, dropCloseRequest, onItsWay, readCloseRequests, readHolds, type CloseRequest, type Failure } from "../remoteTabs";
import { readLiveSessions } from "../wakeTabs";
import { nameOf } from "./openSession";

const ANYWAY = "Close Anyway";

export interface SessionCloserDeps {
  tabSessions: TabSessions<vscode.Tab>;
  dismissals: Pick<Dismissals, "dismiss">;
  refresh(): unknown;
}

export interface SessionCloser extends Feature<unknown> {
  closeTab(sid: string): Promise<boolean>; // false: no tab of this window is known to be the session's, or it stayed open
  closeAway(v: SessionView): Promise<void>; // the row of a session that runs on another Mac
}

export function sessionCloser(kernel: Kernel, deps: SessionCloserDeps): SessionCloser {
  const { log } = kernel;
  const closing = new Set<string>(); // the rows being closed right now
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

  /** A CLI of a window here is at work with the session again. One under a holder is that of the session's new tab on another Mac: it says nothing about the old one. */
  const worksHere = (sid: string): boolean => readLiveSessions().some((s) => s.sessionId === sid && s.status === "busy") && readHolds().get(sid) !== "served";

  /** Only the window with the tab acts; while its record is not settled it looks again at the next refresh. */
  async function serve({ sid, force }: CloseRequest): Promise<void> {
    if (!tabsOf(sid).length) return;
    await dropCloseRequest(sid); // before the tab goes: one that is opened again right after is not meant
    const again = !force && worksHere(sid);
    const closed = !again && (await closeTab(sid));
    log(`close asked by remote-tab ${sid.slice(0, 8)}: ${closed ? "closed" : again ? "kept, it works again" : "the tab stayed open"}`);
  }

  async function end(v: SessionView, mac: string, force: boolean): Promise<Failure | undefined> {
    // While its relay runs here the tab is all there is to close: with it the relay ends the session over there. A tab that waits to be shown has none.
    const relayed = readLiveSessions().some((s) => s.sessionId === v.sessionId && s.remote);
    if (relayed && (await closeTab(v.sessionId))) return undefined;
    if (onItsWay(v.sessionId)) return { why: "it is on its way to this window", refused: false };
    const progress = { location: vscode.ProgressLocation.Window, title: `Closing ${nameOf(v)} on ${mac}…` };
    const failed = await vscode.window.withProgress(progress, () => closeOnMac(v.sessionId, v.machineId, force));
    return failed && { ...failed, why: failed.why || "it is not known which Mac that is" };
  }

  async function closeAway(v: SessionView, force = false): Promise<void> {
    const mac = v.machine ?? v.runsOn;
    if (!mac || v.provider !== "claude" || closing.has(v.key)) return;
    closing.add(v.key);
    let failed: Failure | undefined;
    try {
      if (!force && v.bucket === "working") {
        if ((await vscode.window.showWarningMessage(`${nameOf(v)} is working on ${mac}. Close anyway?`, { modal: true }, ANYWAY)) !== ANYWAY) return;
        force = true;
      }
      failed = await end(v, mac, force);
      log(`close on ${mac} ${v.sessionId.slice(0, 8)}: ${failed?.why ?? "closed"}`);
      if (!failed) await deps.dismissals.dismiss([v.key], Date.now()).catch((e: unknown) => log(`the closed session's row stays: ${String(e)}`));
    } finally {
      closing.delete(v.key);
    }
    if (!failed) return void deps.refresh();
    const choices = failed.refused && !force ? [ANYWAY] : []; // a Mac that gave no answer has not said what would be lost
    if ((await vscode.window.showWarningMessage(`${nameOf(v)} was not closed on ${mac}: ${failed.why}.`, ...choices)) === ANYWAY) await closeAway(v, true);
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
    closeAway: (v) => closeAway(v),
  };
}
