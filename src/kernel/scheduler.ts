/**
 * When the panels refresh. A refresh runs at once when asked, the poll timer, the file watchers and a
 * Codex poll start one at most every REFRESH_GAP_MS, and only one runs at a time (refreshGate.ts).
 */
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { MONITOR_DIR, PROJECTS_DIR } from "../core";
import { BusyClock, DurationRing, HEALTH_EVERY_MS } from "../health";
import { CODEX_MONITOR_DIR } from "../providers/codex";
import { REFRESH_GAP_MS, monitorEventMatters, projectsEventMatters, singleFlight, throttle } from "../refreshGate";
import type { StageGuard } from "../safeStage";
import { SWITCH_PANEL_FILE, SWITCH_STATE_DIR, switchInstalled } from "../switchPanel";
import type { Kernel } from "./features";
import { ensurePrivateDir } from "./privateFiles";

const PROVIDER_SETTINGS = ["enableClaude", "enableCodex", "codexExecutable", "codexPollSeconds", "codexExtraHomes"].map((name) => `claudeSessionMonitor.${name}`);

/** One refresh. */
export interface Cycle {
  readonly now: number; // its start, epoch seconds
  readonly clock: BusyClock; // each await goes through its wait(), so only main-thread time counts
  disposed(): boolean; // the window closed: ask after each await, no file write or network call comes after it
}

export interface SchedulerDeps {
  stages: StageGuard;
  cycle(c: Cycle): Promise<void>;
  switchPanelChanged(): void; // claude-switch rewrote panel.json
  /** A setting that decides which providers are read changed; a refresh follows. `changed` tells whether a full setting name did. */
  providersChanged(changed: (setting: string) => boolean): void;
}

export interface Scheduler {
  refresh(): Promise<void>; // now, or the one that runs already
  request(): void; // as soon as the gap to the last one allows
  disposed(): boolean;
  readonly times: DurationRing; // the main-thread time of the recent refreshes, for the health file's p95
  /** Starts the watchers and the poll timer, then the first refresh; `observe` runs after that one and every HEALTH_EVERY_MS. */
  start(observe: () => void): void;
}

interface CancelableDebounced {
  (): void;
  cancel(): void;
}

function debounce(fn: () => void, ms: number): CancelableDebounced {
  let t: ReturnType<typeof setTimeout> | undefined;
  const wrapped = (() => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = undefined;
      fn();
    }, ms);
  }) as CancelableDebounced;
  wrapped.cancel = () => {
    if (t) clearTimeout(t);
    t = undefined;
  };
  return wrapped;
}

export function createScheduler(kernel: Kernel, deps: SchedulerDeps): Scheduler {
  const { ctx, config } = kernel;
  const times = new DurationRing();
  let lastStart = 0; // of a refresh from any path
  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  ctx.subscriptions.push(
    { dispose: () => void (disposed = true) },
    // Before the features' own listeners: a provider that was switched off is dealt with before any feature hears of it.
    vscode.workspace.onDidChangeConfiguration((e) => {
      const changed = (setting: string): boolean => e.affectsConfiguration(setting);
      if (changed("claudeSessionMonitor.pollIntervalMs")) startPolling();
      if (!PROVIDER_SETTINGS.some(changed)) return;
      deps.providersChanged(changed);
      void refresh();
    }),
  );

  async function timed(): Promise<void> {
    const clock = new BusyClock();
    try {
      if (disposed) return;
      lastStart = Date.now();
      await deps.cycle({ now: lastStart / 1000, clock, disposed: () => disposed });
    } finally {
      times.add(clock.total());
    }
  }

  const refresh = singleFlight(timed, (e) => deps.stages.fail("refresh", e)); // a request while one runs shares it
  const request = throttle(refresh, REFRESH_GAP_MS, () => lastStart);

  /** A folder that cannot be watched is left to the poll timer. */
  function watch(dir: string, matters: (name: string | null) => boolean, changed: () => void, recursive = false): void {
    try {
      const w = fs.watch(dir, { recursive }, (_ev, name) => {
        if (matters(name)) changed();
      });
      w.on("error", () => {});
      ctx.subscriptions.push({ dispose: () => w.close() });
    } catch {
      /* not there, or recursive watch unsupported */
    }
  }

  function startPolling(): void {
    clearInterval(pollTimer);
    pollTimer = setInterval(request, config.pollMs());
  }

  function startWatchers(): void {
    const soon = debounce(request, 200);
    ctx.subscriptions.push({ dispose: () => request.cancel() }, { dispose: () => soon.cancel() });
    for (const dir of [MONITOR_DIR, CODEX_MONITOR_DIR]) {
      try {
        if (kernel.allowed("sharedFiles")) ensurePrivateDir(dir); // observer mode watches only a folder that is there
      } catch {
        continue; // polling still covers it
      }
      watch(dir, monitorEventMatters, soon);
    }
    if (switchInstalled()) {
      const panel = debounce(deps.switchPanelChanged, 1000);
      ctx.subscriptions.push({ dispose: () => panel.cancel() });
      watch(SWITCH_STATE_DIR, (name) => !name || name === path.basename(SWITCH_PANEL_FILE), panel);
    }
    watch(PROJECTS_DIR, projectsEventMatters, soon, true);
  }

  return {
    refresh,
    request,
    disposed: () => disposed,
    times,
    start(observe) {
      startWatchers();
      startPolling();
      ctx.subscriptions.push({ dispose: () => clearInterval(pollTimer) });
      // The first look waits for the first refresh, so what it writes carries what that found.
      void refresh().then(() => {
        if (!disposed) observe();
      });
      const timer = setInterval(observe, HEALTH_EVERY_MS);
      ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
    },
  };
}
