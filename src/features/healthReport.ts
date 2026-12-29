/**
 * What this window reports about itself, every 30 s and when it closes: new occurrences of the errors
 * the stage guard caught go to errors.json (errorRegistry.ts), the window's health file is rewritten
 * (health.ts), and one window sends the overseer heartbeat for all of them (overseerBeat.ts; only
 * where overseer is installed).
 */
import * as fs from "fs";
import * as path from "path";
import { acquireSwitchLock } from "../accountSwitch";
import { MONITOR_DIR } from "../core";
import { readIfThere, saveErrors } from "../errorRegistry";
import { removeHealth, writeHealth, type DurationRing, type HealthDeps } from "../health";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { writePrivateTextAtomic } from "../kernel/privateFiles";
import { OverseerBeat, liveWindows, nodeBeatDeps, overseerBin } from "../overseerBeat";
import { withTimeout } from "../remote";
import type { RowCheckResult } from "../rowCheck";
import type { StageGuard } from "../safeStage";

/** The windows' health files and errors.json. */
export const HEALTH_DIR = path.join(MONITOR_DIR, "health");
const ERRORS_FILE = path.join(HEALTH_DIR, "errors.json");
const CHECK_MS = 60_000; // a look at the rows that does not come back would be the last one

export interface HealthReportDeps {
  stages: StageGuard;
  times(): DurationRing; // of the recent refreshes
  switches(): Readonly<Record<string, Pick<SwitchableFeature<never>, "enabled">>>; // the features with a switch of their own, by their name in health.ts FEATURES
  guardArmed(): boolean;
  holds(): string[] | undefined; // the sessions this window holds, while the remote bridge runs
  openTabs(): string[]; // ended sessions this window lists as open because it has their tab
  checkRows(): Promise<RowCheckResult>;
  attached(): boolean; // clientPing.ts: without an editor this window's file is left to grow old
}

export interface HealthReport {
  openElsewhere(): Set<string>; // the open tabs the other live windows report
  write(): void; // the health file, now; nothing before start() or once the window closed
  observe(): void; // all three
  start(): void; // from here on write() works, and closing the window saves the errors and removes the file
}

export function healthReport(kernel: Kernel, deps: HealthReportDeps): HealthReport {
  const { allowed, config, log } = kernel;
  const { win, version } = kernel.host;
  const { stages } = deps;
  const beatDeps = nodeBeatDeps(HEALTH_DIR, overseerBin(), () => allowed("sharedFiles"), log);
  const overseer = new OverseerBeat(beatDeps);
  let started = false;
  let rowCheck: RowCheckResult | undefined;
  let checking = false;

  const saveStageErrors = (): void => {
    const records = stages.unsaved();
    const files = { file: ERRORS_FILE, shared: () => allowed("sharedFiles"), lock: (file: string) => acquireSwitchLock(file), read: readIfThere, write: writePrivateTextAtomic };
    if (records.length && saveErrors(records, version, win, files)) stages.saved(records);
  };
  const health = (): HealthDeps => ({
    dir: HEALTH_DIR,
    win,
    pid: process.pid,
    version,
    nowMs: () => Date.now(),
    enabled: () => ({
      sessions: config.claudeEnabled() || config.codexEnabled(),
      limits: config.claudeEnabled(),
      dailyReload: allowed("dailyReload") && config.dailyReload(),
      ...Object.fromEntries(Object.entries(deps.switches()).map(([name, feature]) => [name, feature.enabled()])),
    }),
    failures: () => stages.lastFailures(),
    refresh: deps.times(),
    guardArmed: deps.guardArmed,
    holds: deps.holds,
    openTabs: deps.openTabs,
    rowCheck: () => rowCheck,
    shared: () => allowed("sharedFiles"),
    write: writePrivateTextAtomic,
    remove: (file) => fs.rmSync(file, { force: true }),
  });
  const write = (): void => {
    if (started && deps.attached()) stages.safe("health", () => writeHealth(health()));
  };

  return {
    openElsewhere: () => new Set(liveWindows(beatDeps, Date.now()).flatMap((w) => (w.win === win ? [] : w.openTabs ?? []))),
    write,
    observe() {
      stages.safe("error registry", saveStageErrors);
      write();
      // The next beat reports it: on a busy computer the look at the processes takes seconds.
      if (allowed("sharedFiles") && !checking) {
        checking = true;
        void withTimeout(() => deps.checkRows(), CHECK_MS, undefined).then((r) => void (rowCheck = r)).catch((e: unknown) => stages.fail("row check", e)).finally(() => void (checking = false));
      }
      void overseer.tick().catch((e: unknown) => stages.fail("overseer", e));
    },
    start() {
      started = true;
      kernel.ctx.subscriptions.push({
        dispose: () => {
          started = false;
          stages.safe("error registry", saveStageErrors);
          stages.safe("health", () => removeHealth(health()));
        },
      });
    },
  };
}
