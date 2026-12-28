/** Loads the runtime bundle for the loader (extension.ts), and what the two agree on. */
import * as v8 from "v8";
import type * as vscode from "vscode";
import type { GuardDeps, RestartGuardState } from "./restartGuard";

export type ViewId = "claudeSessionMonitor.view" | "claudeSessionMonitor.limits";

/** What the loader does for the runtime: VS Code asks for a view and for the guard's editor only where they were first registered. */
export interface Loader {
  registerView(id: ViewId, provider: vscode.WebviewViewProvider): void; // `provider` draws the view from now on
  restartGuard(deps: GuardDeps): RestartGuardState;
}

export interface Runtime {
  activate(ctx: vscode.ExtensionContext, loader: Loader): void;
}

const API = Symbol.for("claudeSessionMonitor.vscode"); // vscodeShim.cjs, the bundle's `vscode`, reads it while the bundle loads

export function loadRuntime(file: string, api: typeof vscode): Runtime {
  const scope = globalThis as { [API]?: typeof vscode };
  scope[API] = api;
  v8.setFlagsFromString("--no-compilation-cache"); // the cache would keep every build ever loaded in memory (docs/hot-reload-spike.md)
  try {
    return require(file) as Runtime;
  } finally {
    v8.setFlagsFromString("--compilation-cache");
    delete scope[API];
  }
}
