/**
 * Limit burn as a kernel feature: what each session spends, read from the transcripts
 * (subagents included) every few seconds, turned into 5h-limit percent with the account's
 * own gauge history and ranked on the Usage limits view's Burn tab. A refresh starts a
 * tick, once it has collected the sessions a ranking names, and does not wait for it.
 */
import * as path from "path";
import { calibrate } from "../burn";
import { BURN_WINDOWS, DEFAULT_BURN_WINDOW_MS, buildBurnPayload, burnShares, gaugeSamplesFromHistory, resolveScale, type BurnPayload } from "../burnPayload";
import { BurnTracker } from "../burnTracker";
import { PROJECTS_DIR, readLimitsHistory } from "../core";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { groupOf } from "../view";

const HORIZON_MS = 5.5 * 3_600_000;
const EVERY_SEC = 5;

export interface BurnFeatureDeps {
  rows(): SessionView[];
  show(payload: BurnPayload): void;
  open(v: SessionView): void; // a click on a ranked session
}

export interface BurnFeature extends SwitchableFeature<{ now: number }> {
  /** A Burn tab click: one of BURN_WINDOWS, or a session row to open. */
  action(action: "open" | "window", value: string): void;
  shares(): Map<string, number> | null; // by session id; null until the first transcript scan finished
  hogId(): string | null; // the session that spends a meaningful share of the last 5 hours
}

export function burnFeature(kernel: Kernel, deps: BurnFeatureDeps): BurnFeature {
  const { globalState } = kernel.ctx;
  const tracker = new BurnTracker({ projectsDir: PROJECTS_DIR, horizonMs: HORIZON_MS });
  let windowMs = DEFAULT_BURN_WINDOW_MS;
  let scales: Readonly<Record<string, number>> = {};
  let shares: Map<string, number> | null = null;
  let hogId: string | null = null;
  let lastTick = 0;
  let disposed = false;

  async function tick(): Promise<void> {
    await tracker.refresh();
    if (disposed) return;
    const nowMs = Date.now();
    const samples = gaugeSamplesFromHistory(readLimitsHistory(240));
    const latest = samples.length ? samples[samples.length - 1] : null;
    const fresh = calibrate(samples, tracker.records(), { sinceTs: nowMs - HORIZON_MS });
    const resolved = resolveScale(fresh, latest?.acct ?? null, scales);
    if (resolved.cache !== scales) {
      scales = resolved.cache;
      void globalState.update("burnScaleByAcct", scales);
    }
    const summary5h = tracker.summary(5 * 3_600_000);
    const top = summary5h.sessions[0];
    shares = burnShares(summary5h);
    hogId = top && top.share >= 0.25 && top.cost >= 10 ? top.sessionId : null;
    const listed = new Map(deps.rows().filter((v) => v.provider === "claude").map((v) => [v.sessionId, v] as const));
    deps.show(
      buildBurnPayload({
        summary: tracker.summary(windowMs),
        scale: resolved.scale,
        sessionPct: latest && nowMs - latest.ts <= 600_000 ? latest.pct : null,
        nowMs,
        lookup: (id) => {
          const v = listed.get(id);
          if (v) return { title: v.title, openId: v.key, ended: groupOf(v) === "ended" };
          const dir = path.basename(tracker.cwdOf(id) ?? "");
          return { title: tracker.titleOf(id) ?? `${dir || "session"} ${id.slice(0, 8)}`, openId: "", ended: true };
        },
      }),
    );
  }

  return {
    name: "burn",
    enabled: kernel.config.claudeEnabled,
    start() {
      const stored = globalState.get<number>("burnWindowMs", DEFAULT_BURN_WINDOW_MS);
      if (BURN_WINDOWS.some((w) => w.ms === stored)) windowMs = stored;
      scales = globalState.get<Record<string, number>>("burnScaleByAcct") ?? {};
    },
    refresh({ now }) {
      if (!kernel.config.claudeEnabled() || now - lastTick <= EVERY_SEC) return;
      lastTick = now;
      return tick();
    },
    dispose() {
      disposed = true;
    },
    action(action, value) {
      if (action === "window") {
        const ms = Number(value);
        if (!BURN_WINDOWS.some((w) => w.ms === ms)) return;
        windowMs = ms;
        void globalState.update("burnWindowMs", ms);
        void tick().catch((e: unknown) => kernel.log("burn tick error: " + String(e)));
        return;
      }
      const v = deps.rows().find((session) => session.key === value);
      if (v) deps.open(v);
    },
    shares: () => shares,
    hogId: () => hogId,
  };
}
