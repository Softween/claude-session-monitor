/**
 * Folders a remote newSession may use (remoteCwds.ts). While the bridge runs,
 * every window adds its workspace folders while it trusts them (and drops them
 * while it does not) and the cwds of the sessions it lists, in globalState
 * shared by all windows, so each window offers and accepts the same list.
 */
import * as fs from "fs";
import * as vscode from "vscode";
import type { SessionView } from "../providers/types";
import { remoteCwdRoots } from "../remoteBridge";
import { allowedCwds, mergeSeen, withoutPaths } from "../remoteCwds";

const TRUSTED_FOLDERS_KEY = "remote.trustedFolders";
const SESSION_CWDS_KEY = "remote.sessionCwds";

/** `rows`: the sessions this Mac lists. */
export function remoteFolders(ctx: vscode.ExtensionContext, rows: () => readonly SessionView[]) {
  let lastFolderRecord = 0;
  let cwdsCache: { at: number; list: string[] } | undefined;
  const own = () =>
    (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  const isRealDirectory = (p: string): boolean => {
    try {
      return fs.statSync(p).isDirectory() && fs.realpathSync(p) === p;
    } catch {
      return false;
    }
  };
  function record(now: number): void {
    if (now - lastFolderRecord < 60_000) return;
    lastFolderRecord = now;
    const folders = own();
    const known = mergeSeen(ctx.globalState.get(TRUSTED_FOLDERS_KEY), [], now);
    const trusted = vscode.workspace.isTrusted ? mergeSeen(known, folders.map((p) => [p, now] as const), now) : withoutPaths(known, folders);
    const cwds = rows().filter((v) => v.cwd).map((v) => [v.cwd as string, v.lastActivityMs] as const);
    void ctx.globalState.update(TRUSTED_FOLDERS_KEY, trusted);
    void ctx.globalState.update(SESSION_CWDS_KEY, mergeSeen(ctx.globalState.get(SESSION_CWDS_KEY), cwds, now));
    cwdsCache = undefined;
  }
  /** The snapshot's allowedCwds, recomputed at most every 30 s unless `fresh` (a newSession check). */
  function allowed(fresh = false): string[] {
    const now = Date.now();
    record(now);
    if (!fresh && cwdsCache && now - cwdsCache.at < 30_000) return cwdsCache.list;
    const list = allowedCwds({
      trusted: mergeSeen(ctx.globalState.get(TRUSTED_FOLDERS_KEY), [], now),
      sessions: mergeSeen(ctx.globalState.get(SESSION_CWDS_KEY), [], now),
      now,
      exists: isRealDirectory,
      cwdRoots: remoteCwdRoots(),
    });
    cwdsCache = { at: now, list };
    return list;
  }
  return { own, allowed };
}
