/**
 * extension.ts - the loader: what VS Code starts (dist/extension.js). It holds the registrations that have
 * to stay as they are while the window is open: the two webview views and the restart guard. Everything
 * else is the runtime (runtime.ts, dist/runtime.js), which gets VS Code's API from here instead of asking
 * for it, so that another build of it can take over in a running window (docs/hot-reload-spike.md): the one
 * staged in the folder claudeSessionMonitor.dev.runtimeDir names, none by default.
 */
import * as vscode from "vscode";
import { embeddedBuild, loadRuntime, type Build, type Kept, type ViewId } from "./loadRuntime";
import { sharedGuard } from "./restartGuard";
import { RuntimeScope } from "./runtimeScope";
import { RuntimeSwitch, type Started } from "./runtimeSwitch";
import { markBad, stagedRuntimes } from "./stagedRuntime";
import { ViewHost } from "./viewHost";

const VIEWS: readonly ViewId[] = ["claudeSessionMonitor.view", "claudeSessionMonitor.limits"];
const CHECK_MS = 5_000;

/** The user's own value only: the setting names code to run, and a workspace must not choose it. */
function runtimeDir(): string {
  const dir = vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<unknown>("dev.runtimeDir")?.globalValue;
  return typeof dir === "string" ? dir.trim() : "";
}

export function activate(ctx: vscode.ExtensionContext): void {
  const embedded = embeddedBuild((ctx.extension?.packageJSON as { version?: string } | undefined)?.version ?? "0.0.0");
  const views = new ViewHost();
  const restartGuard = sharedGuard(ctx);
  const kept: Kept = { resumeTerminals: new Map(), seedHolds: new Map(), unansweredClaims: {}, sweptReset: { fireAt: 0 }, calmReload: { snoozedUntil: 0, noticeShown: false, asked: false } };

  const start = (build: Build): Started => {
    const scope = new RuntimeScope(vscode, ctx, build.version);
    try {
      const active = loadRuntime(build, scope.api).activate(scope.ctx, {
        registerView: (id, provider) => views.drawWith(id, provider, scope),
        restartGuard,
        kept,
      });
      views.redraw();
      return { ...active, busy: () => [...active.busy(), ...(scope.asking() ? ["an open question"] : [])], stop: () => scope.end() };
    } catch (e) {
      try {
        scope.end();
      } catch (unclosed) {
        throw new AggregateError([e, unclosed], `${String(e)}; ${String(unclosed)}`);
      }
      throw e;
    }
  };

  const staged = stagedRuntimes(embedded.installedMs);
  const runtimes = new RuntimeSwitch(
    {
      start,
      wanted() {
        const dir = runtimeDir();
        return dir ? staged(dir) : embedded;
      },
      reject: (build, why) => {
        if (build !== embedded) markBad(build, why);
      },
      lost: (why) => void vscode.window.showErrorMessage(`Agent Sessions stopped in this window; your sessions keep running. It starts again with the window. ${why}`),
    },
    embedded, // first: a build that does not load leaves nothing registered
  );
  const timer = setInterval(() => void runtimes.check(), CHECK_MS);
  ctx.subscriptions.push(runtimes, { dispose: () => clearInterval(timer) });
  for (const id of VIEWS) ctx.subscriptions.push(vscode.window.registerWebviewViewProvider(id, views.provider(id)));
}

export function deactivate(): void {}
