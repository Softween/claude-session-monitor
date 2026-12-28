/** Loads a build of the runtime for the loader (extension.ts), and what the two agree on. */
import { createHash } from "crypto";
import * as fs from "fs";
import { createRequire } from "module";
import * as path from "path";
import * as v8 from "v8";
import { compileFunction } from "vm";
import type * as vscode from "vscode";
import type { ReloadKept } from "./dailyReload";
import type { UnresolvedClaims } from "./features/resets";
import type { OwnerHold } from "./loginOwner";
import type { GuardDeps, RestartGuardState } from "./restartGuard";
import type { ResumeEntry } from "./resumeRegistry";

/** Raise it with every change to Loader, Kept, Runtime or ActiveRuntime: a loader takes only staged builds made for the same number. */
export const RUNTIME_API = 2;

export type ViewId = "claudeSessionMonitor.view" | "claudeSessionMonitor.limits";

/** What the window must still know after another build took over. The features read and change it in place. */
export interface Kept {
  readonly resumeTerminals: Map<string, ResumeEntry<vscode.Terminal>>; // by session id
  readonly seedHolds: Map<string, OwnerHold>; // by account id: stored logins that are not to be seeded, nor renewed when they are another account's
  readonly unansweredClaims: UnresolvedClaims; // the same limit reset is asked for again, not a second one
  readonly sweptReset: { fireAt: number }; // the last reset auto-resume swept for: declined there, it does not ask or type again
  readonly calmReload: ReloadKept; // the user's answers to its notices, and how long it has waited
}

/** What the loader does for the runtime: VS Code asks for a view and for the guard's editor only where they were first registered. */
export interface Loader {
  registerView(id: ViewId, provider: vscode.WebviewViewProvider): void; // `provider` draws the view from now on
  restartGuard(deps: GuardDeps): RestartGuardState;
  readonly kept: Kept;
}

/** A runtime that was activated, as the loader sees it. */
export interface ActiveRuntime {
  log(msg: string, feature?: string): void;
  busy(): string[]; // what must not be cut off now; another build takes over only while this is empty
  readonly firstRefresh: Promise<void>; // the Sessions view has its rows and every feature had its first refresh; neither promise rejects
  readonly settled: Promise<void>; // what that refresh left under way in the background is over, which can take minutes: a scan of all transcripts
  failed(): string[]; // the stages that failed (safeStage.ts)
}

export interface Runtime {
  activate(ctx: vscode.ExtensionContext, loader: Loader): ActiveRuntime;
}

/** One build of the runtime. Its text stays in memory, so that going back to it needs no file. */
export interface Build {
  readonly id: string; // the SHA-256 of the file
  readonly version: string;
  readonly file: string;
  readonly source: string;
}

export function buildOf(file: string, bytes: Buffer, version: string): Build {
  return { id: createHash("sha256").update(bytes).digest("hex"), version, file, source: bytes.toString("utf8") };
}

/** The build that is part of the installed extension, and when that was installed. */
export function embeddedBuild(version: string): Build & { readonly installedMs: number } {
  const file = path.join(__dirname, "runtime.js");
  return { ...buildOf(file, fs.readFileSync(file), version), installedMs: fs.statSync(file).mtimeMs };
}

const API = Symbol.for("claudeSessionMonitor.vscode"); // vscodeShim.cjs, the bundle's `vscode`, reads it while the bundle loads

/** Runs the text that was read and checked, not the file again. No module cache holds the result, so an unloaded build can be collected. */
export function loadRuntime(build: Build, api: typeof vscode): Runtime {
  const scope = globalThis as { [API]?: typeof vscode };
  const module = { exports: {} as Runtime };
  scope[API] = api;
  v8.setFlagsFromString("--no-compilation-cache"); // the cache would keep every build ever loaded in memory (docs/hot-reload-spike.md)
  try {
    const run = compileFunction(build.source, ["module", "exports", "require", "__filename", "__dirname"], { filename: build.file });
    run(module, module.exports, createRequire(build.file), build.file, path.dirname(build.file));
    return module.exports;
  } finally {
    v8.setFlagsFromString("--compilation-cache");
    delete scope[API];
  }
}
