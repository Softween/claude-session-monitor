/**
 * extension.ts - the loader: what VS Code starts (dist/extension.js). It holds the registrations that have
 * to stay as they are while the window is open: the two webview views and the restart guard. Everything
 * else is the runtime (runtime.ts, dist/runtime.js), which gets VS Code's API from here instead of asking
 * for it, so that another build of it can take over in a running window (docs/hot-reload-spike.md).
 */
import * as path from "path";
import * as vscode from "vscode";
import { loadRuntime, type ViewId } from "./loadRuntime";
import { activateRestartGuard } from "./restartGuard";

const VIEWS: readonly ViewId[] = ["claudeSessionMonitor.view", "claudeSessionMonitor.limits"];

export function activate(ctx: vscode.ExtensionContext): void {
  const runtime = loadRuntime(path.join(__dirname, "runtime.js"), vscode); // first: a build that does not load leaves nothing registered
  const drawnBy = new Map<ViewId, vscode.WebviewViewProvider>();
  for (const id of VIEWS) {
    ctx.subscriptions.push(vscode.window.registerWebviewViewProvider(id, { resolveWebviewView: (...shown) => drawnBy.get(id)?.resolveWebviewView(...shown) }));
  }
  runtime.activate(ctx, {
    registerView: (id, provider) => void drawnBy.set(id, provider),
    restartGuard: (deps) => activateRestartGuard(ctx, deps),
  });
}

export function deactivate(): void {}
