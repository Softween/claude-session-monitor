/**
 * Auto-resume (rules in ../autoResume.ts) as a kernel feature: when sessions are limited,
 * schedule one staggered resume sweep of those sessions for just after the window resets.
 * A limited session's own choice (remote `autoResume`) overrides the setting. The sweep
 * itself, shared with Resume All, is runtime.ts's.
 */
import * as vscode from "vscode";
import type { AutomationGate } from "../automationGate";
import { OVERRIDES_KEY, RESET_PAST_MS, limitedToResume, nextReset, readOverrides, rowAutoResume, settledOverrides, sweepQueue, withOverride, type Overrides } from "../autoResume";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import type { SessionView } from "../providers/types";
import type { FleetAutoResume } from "../remote";

const CLEARED_MS = 90_000; // after the reset, so the limit has actually cleared
const SAME_RESET_MS = 120_000;

export interface AutoResumeFeatureDeps {
  rows(): SessionView[];
  sessionResetMs(): number | null | undefined; // the reset of the active login's 5-hour gauge
  gate(): AutomationGate;
  sweeping(): boolean; // a typing sweep runs
  inThisWindow(views: SessionView[]): SessionView[];
  sweep(queue: SessionView[], cut: () => void): void; // `cut`: this build ended in the middle of it
  swept: { fireAt: number }; // the reset whose sweep started: that reset is not scheduled again
}

export interface AutoResumeFeature extends SwitchableFeature<{ allViews: SessionView[] }> {
  row(v: SessionView): FleetAutoResume | null; // a limited row's state for the remote snapshot
  set(v: SessionView, on: boolean): Promise<void>; // one session's own choice
  sweepAt(): number; // the scheduled sweep (epoch ms), 0 without one
  wanted(): boolean; // the setting or some session's own choice asks for a sweep
  cancel(): void; // drop the scheduled sweep
}

export function autoResumeFeature(kernel: Kernel, deps: AutoResumeFeatureDeps): AutoResumeFeature {
  const { config, log } = kernel;
  const { globalState } = kernel.ctx;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sweepAt = 0;
  let disposed = false;
  const overrides = (): Overrides => readOverrides(globalState.get(OVERRIDES_KEY), Date.now());

  function cancel(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    sweepAt = 0;
  }

  function fire(fireAt: number): void {
    timer = undefined;
    sweepAt = 0;
    if (disposed || !config.claudeEnabled() || deps.sweeping()) return;
    const held = deps.gate().blocker("autoResume");
    if (held) {
      log(`auto-resume skipped: ${held}`);
      return;
    }
    const queue = deps.inThisWindow(sweepQueue(deps.rows(), overrides(), config.autoResumeAll()));
    if (!queue.length) return; // every window sweeps its own sessions; one without any stays silent (and retries)
    deps.swept.fireAt = fireAt; // started: later refreshes must not re-arm this reset every 5 s
    void vscode.window.showInformationMessage("Claude Sessions: limit reset — starting auto resume sweep.");
    deps.sweep(queue, () => (deps.swept.fireAt = 0)); // the build that takes over does the rest
  }

  function schedule(views: SessionView[]): void {
    if (!kernel.allowed("autoResume")) return; // observer mode: no sweep is ever scheduled
    const limited = config.claudeEnabled() ? limitedToResume(views, overrides(), config.autoResumeAll()) : [];
    if (!limited.length) return cancel();
    const nowMs = Date.now();
    const target = nextReset(limited, deps.sessionResetMs(), nowMs);
    if (!target || target < nowMs - RESET_PAST_MS) return cancel();
    const fireAt = target + CLEARED_MS;
    if (Math.abs(fireAt - deps.swept.fireAt) < SAME_RESET_MS) return; // this reset's sweep already ran
    if (timer && Math.abs(fireAt - sweepAt) < SAME_RESET_MS) return; // close enough, keep it
    cancel();
    sweepAt = fireAt;
    const delay = Math.max(5_000, fireAt - nowMs);
    log(`auto-resume scheduled in ${Math.round(delay / 1000)}s`);
    timer = setTimeout(() => fire(fireAt), delay);
  }

  return {
    name: "auto-resume",
    enabled: () => kernel.allowed("autoResume") && config.claudeEnabled() && config.autoResumeAll(),
    refresh({ allViews }) {
      const settled = settledOverrides(overrides(), allViews); // a session's own choice ends with its limit
      if (settled) void globalState.update(OVERRIDES_KEY, settled);
      schedule(allViews);
    },
    dispose() {
      disposed = true;
      cancel();
    },
    row: (v) => rowAutoResume(v, overrides(), config.autoResumeAll(), sweepAt),
    async set(v, on) {
      await globalState.update(OVERRIDES_KEY, withOverride(overrides(), v.sessionId, on, Date.now()));
      schedule(deps.rows());
    },
    sweepAt: () => sweepAt,
    wanted: () => config.autoResumeAll() || Object.values(overrides()).some((o) => o.enabled),
    cancel,
  };
}
