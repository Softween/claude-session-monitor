/**
 * The debug log of one activation, ~/.claude/session-monitor/csm-debug.log: one JSON line per message,
 * from every window (debugLog.ts), best-effort. Observer mode (observerMode.ts) never writes that shared
 * file: a dev host logs to an Output channel of its own.
 */
import * as vscode from "vscode";
import { acquireSwitchLock } from "../accountSwitch";
import { MONITOR_DIR } from "../core";
import { DebugLog, withoutBearer } from "../debugLog";
import type { Kernel } from "./features";

const LOG_FILE = `${MONITOR_DIR}/csm-debug.log`;

function observerLog(ctx: vscode.ExtensionContext): (msg: string) => void {
  const channel = vscode.window.createOutputChannel("Agent Session Monitor (observer)", { log: true });
  let open = true;
  ctx.subscriptions.push(channel, { dispose: () => void (open = false) });
  return (msg) => {
    if (open) channel.info(withoutBearer(msg));
  };
}

/** Appends one line; `feature` names it when the first word does not (debugLog.ts). `shared`: this window may write the shared file. */
export function activationLog(ctx: vscode.ExtensionContext, window: { win: string; version: string }, shared: boolean): Kernel["log"] {
  if (!shared) return observerLog(ctx);
  const debugLog = new DebugLog({ file: LOG_FILE, pid: process.pid, lock: (file) => acquireSwitchLock(file) });
  debugLog.identify(window.win, window.version);
  return (msg, feature) => debugLog.write(msg, feature);
}
