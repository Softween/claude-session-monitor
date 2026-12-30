/**
 * Closing a session together with its tab: one of another Mac from its row, and the tabs remote-tab asks this Mac's
 * windows to close (remoteTabs.ts CLOSE_DIR). A tab goes only by the session VS Code recorded for it (editorRecord.ts), never by
 * its name, but also while it is in front and in use: a person asked for it.
 *
 * The other Mac can take seconds to answer, so the row goes first and comes back when that Mac says no. The tab of an idle session in
 * this window goes at once too, and its CLI over there with it, as with any closed tab. What else would be lost with a session only
 * remote-tab can tell: then it is asked before the tab goes.
 */
import * as vscode from "vscode";
import type { Dismissals } from "../dismissals";
import type { TabSessions } from "../editorRecord";
import { claudeTabs } from "../kernel/editorTabs";
import type { Feature, Kernel } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { closeOnMac, dropCloseRequest, idleOn, onItsWay, readCloseRequests, readHolds, type CloseRequest, type Failure } from "../remoteTabs";
import { groupOf } from "../view";
import { readLiveSessions } from "../wakeTabs";
import { nameOf } from "./openSession";

const ANYWAY = "Close Anyway";
const SETTLED_MS = 30_000; // macpair's word of a wake-up set at the end of a turn has come by then
const LIST_HOLDS_MS = 30_000; // the message can stand for hours, and by then more would be lost than it says

export interface SessionCloserDeps {
  tabSessions: TabSessions<vscode.Tab>;
  dismissals: Pick<Dismissals, "dismiss">;
  refresh(): unknown;
  hide(v: SessionView, gone: boolean): void; // the row leaves the list this moment; not gone: it is back
}

export interface SessionCloser extends Feature<unknown> {
  closeTab(sid: string): Promise<boolean>; // false: no tab of this window is known to be the session's, or it stayed open
  closeAway(v: SessionView): Promise<void>; // the row of a session that runs on another Mac
}

export function sessionCloser(kernel: Kernel, deps: SessionCloserDeps): SessionCloser {
  const { log } = kernel;
  const closing = new Set<string>(); // the rows being closed right now
  let serving = false;

  /** The session's tabs; with `ms` only those that are surely its own and were open then. */
  function tabsOf(sid: string, ms?: number): vscode.Tab[] {
    const own = claudeTabs(deps.tabSessions).filter((t) => t.sid === sid).map((t) => t.tab); // reads the record, which the next line asks about
    return ms === undefined ? (deps.tabSessions.settled ? own : []) : own.filter((tab) => deps.tabSessions.sureSince(tab, ms));
  }

  async function closeTab(sid: string, ms?: number): Promise<boolean> {
    const tabs = tabsOf(sid, ms);
    try {
      return tabs.length > 0 && (await vscode.window.tabGroups.close(tabs, true));
    } catch (e) {
      log(`close tab ${sid.slice(0, 8)}: ${String(e)}`);
      return false;
    }
  }

  /** A CLI of a window here is at work with the session again. One under a holder is that of the session's new tab on another Mac: it says nothing about the old one. */
  const worksHere = (sid: string): boolean => readLiveSessions().some((s) => s.sessionId === sid && s.status === "busy") && readHolds().get(sid) !== "served";

  /** Only the window with the tab acts, and only on one that was open when it was asked; while it is not sure whose the tab is it looks again at the next refresh. */
  async function serve({ sid, force, ms }: CloseRequest): Promise<void> {
    if (!tabsOf(sid, ms).length) return;
    await dropCloseRequest(sid); // before the tab goes: one that is opened again right after is not meant
    const again = !force && worksHere(sid);
    const closed = !again && (await closeTab(sid, ms));
    log(`close asked by remote-tab ${sid.slice(0, 8)}: ${closed ? "closed" : again ? "kept, it works again" : "the tab stayed open"}`);
  }

  /** The tab here relays an idle CLI, which ends with it, and nothing that this Mac can know of would be lost. */
  function nothingToLose(v: SessionView, ms: number): boolean {
    const relayed = readLiveSessions().some((s) => s.sessionId === v.sessionId && s.remote && s.status === "idle" && ms - (s.statusMs ?? ms) >= SETTLED_MS);
    return relayed && groupOf(v) === "done" && idleOn(v.sessionId, v.machineId, ms / 1000) && v.wakeAhead === false && !deps.tabSessions.drafted(v.sessionId);
  }

  async function closeOrAsk(v: SessionView, mac: string, force: boolean): Promise<Failure | undefined> {
    const now = Date.now();
    if (!force && nothingToLose(v, now) && (await closeTab(v.sessionId, now))) return undefined;
    return end(v, mac, force);
  }

  async function end(v: SessionView, mac: string, force: boolean): Promise<Failure | undefined> {
    if (onItsWay(v.sessionId)) return { why: "it is on its way to this window", refused: false };
    const progress = { location: vscode.ProgressLocation.Window, title: `Closing ${nameOf(v)} on ${mac}…` };
    const failed = await vscode.window.withProgress(progress, () => closeOnMac(v.sessionId, v.machineId, force));
    return failed && { ...failed, why: failed.why || "it is not known which Mac that is" };
  }

  async function closeAway(v: SessionView, force = false): Promise<void> {
    const mac = v.machine ?? v.runsOn;
    if (!mac || v.provider !== "claude" || closing.has(v.key)) return;
    closing.add(v.key);
    deps.hide(v, true);
    let failed: Failure | undefined;
    try {
      failed = await closeOrAsk(v, mac, force);
      log(`close on ${mac} ${v.sessionId.slice(0, 8)}: ${failed?.why ?? "closed"}`);
      if (!failed) await deps.dismissals.dismiss([v.key], Date.now()).catch((e: unknown) => log(`the closed session's row stays: ${String(e)}`));
    } catch (e) {
      failed = { why: String(e), refused: false };
    } finally {
      closing.delete(v.key);
    }
    if (!failed) return void deps.refresh(); // it serves remote-tab's request for a tab of this window
    deps.hide(v, false);
    const choices = failed.refused && !force ? [ANYWAY] : [];
    const shown = Date.now();
    const answer = await vscode.window.showWarningMessage(`${nameOf(v)} was not closed on ${mac}: ${failed.why}.`, ...choices);
    if (answer === ANYWAY) await closeAway(v, Date.now() - shown < LIST_HOLDS_MS);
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
    closeTab: (sid) => closeTab(sid),
    closeAway: (v) => closeAway(v),
  };
}
