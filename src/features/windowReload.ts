/** The two automatic window reloads: the daily one (dailyReload.ts) and the one after the renderer of the Claude Code tabs crashed (crashReload.ts). */
import * as vscode from "vscode";
import { activateCrashReload, type CrashReloader } from "../crashReload";
import { activateDailyReload, inFlight, type DailyReloader, type ReloadKept } from "../dailyReload";
import { isClaudePanelTab, loadedClaudeTabs } from "../kernel/editorTabs";
import type { Feature, Kernel } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { tabMemoryProbe } from "../tabMemory";
import { groupOf } from "../view";
import { ownSessions, type nodeProbes } from "../wakeTabs";
import { coverClaudeTabs, uncover, uncoverLater } from "./reloadCover";

export interface WindowReloadDeps {
  kept: ReloadKept; // the daily reload's
  rows(): SessionView[]; // this Mac's sessions
  probes: ReturnType<typeof nodeProbes>;
  busy(): boolean; // a tab wake or a typing sweep runs
}

/** `busy`: a reload is under way or owed; another build would forget it. */
interface WindowReload extends Feature<unknown> {
  busy(): boolean;
}

/** The reloads this window may do. */
export function windowReloads(kernel: Kernel, deps: WindowReloadDeps): WindowReload[] {
  let daily: DailyReloader | undefined;
  let crash: CrashReloader | undefined;
  /** The running sessions and which of them this window's Claude Code tabs host; `own` undefined: unreadable. */
  const tabSessions = async () => {
    const live = deps.probes.liveSessions();
    const parents = await deps.probes.parentPids();
    return { live, own: parents ? new Set(ownSessions(live, parents, process.pid)) : undefined };
  };
  // Reload the window at a calm moment once it has been open dailyReloadAfterHours or the Claude Code tabs hold dailyReloadMemoryGB.
  const startDailyReload = () => {
    const loaded = loadedClaudeTabs(kernel.ctx.subscriptions, deps.kept);
    uncoverLater(kernel.ctx, kernel.log); // this window may be the reloaded one
    daily = activateDailyReload(kernel.ctx, {
      kept: deps.kept,
      log: kernel.log,
      idleMs: deps.probes.idleMs,
      // This window's sessions with work in flight (inFlight); every session when ownership cannot be read.
      working: async () => {
        const { live, own } = await tabSessions();
        return inFlight(live, deps.rows().filter((v) => groupOf(v) === "working").map((v) => v.sessionId), own);
      },
      busy: deps.busy,
      tabMemory: tabMemoryProbe(kernel.ctx, kernel.host.win, async () => loaded()),
      cover: (turkish) => coverClaudeTabs(kernel.ctx, turkish),
      uncover: () => void uncover(kernel.log),
    });
  };
  // Reload the window when the renderer that draws its Claude Code tabs crashed and left them grey.
  const startCrashReload = () => {
    crash = activateCrashReload(kernel.ctx, {
      log: kernel.log,
      busy: deps.busy,
      claudeTabs: () => vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.filter(isClaudePanelTab).length, 0),
    });
  };
  return [
    ...(kernel.allowed("dailyReload") ? [{ name: "daily reload", start: startDailyReload, busy: () => !!daily?.busy() }] : []),
    ...(kernel.allowed("crashReload") ? [{ name: "crash reload", start: startCrashReload, busy: () => !!crash?.busy() }] : []),
  ];
}
