/**
 * The toasts and native macOS notifications as a kernel feature: a session that hits its limit,
 * waits, finishes a turn, closes its work or goes silent, idle sessions that hold memory, and an
 * account near its limit. Each has its own setting. Refresh it last: the panels come first.
 */
import { execFile } from "child_process";
import * as vscode from "vscode";
import { humanizeAge } from "../core";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { providerLabel, type SessionView } from "../providers/types";
import type { StageGuard } from "../safeStage";
import { fmtMb, groupOf, plainText, truncate, type GroupKey, type OfficialGauge } from "../view";

export interface NotificationsFeatureDeps {
  stages: StageGuard; // each kind of alert fails alone
  resources(v: SessionView): { cpu: number; rssMb: number } | undefined; // the session's processes, sampled lately
  openTranscript(v: SessionView): void;
}

export interface NotificationsFeature extends SwitchableFeature<{ now: number; allViews: SessionView[] }> {
  usage(gauges: readonly OfficialGauge[]): void; // the active login's fresh usage
}

export function notificationsFeature(kernel: Kernel, deps: NotificationsFeatureDeps): NotificationsFeature {
  const cfg = kernel.host.configuration;
  const lastSeen = new Map<string, GroupKey>();
  const lastClosing = new Map<string, NonNullable<SessionView["closing"]>>(); // each session's newest observed closing line (notifyOnClosed)
  const stuckNotified = new Set<string>();
  const usageWarned = new Set<string>(); // gauge keys
  let firstPaintDone = false;
  let lastIdleRamWarn = 0;

  const notifyWaiting = (): boolean => cfg().get<boolean>("notifyOnWaiting", true);
  const notifyLimited = (): boolean => cfg().get<boolean>("notifyOnLimited", true);
  const notifyDone = (): boolean => cfg().get<boolean>("notifyOnDone", false);
  const notifyClosed = (): boolean => cfg().get<boolean>("notifyOnClosed", false);
  const stuckMinutes = (): number => cfg().get<number>("stuckAlertMinutes", 5);
  const idleRamMb = (): number => cfg().get<number>("idleRamWarnMb", 2000);
  const usagePercent = (): number => cfg().get<number>("usageWarnPercent", 85);

  function showPanel(choice: string | undefined): void {
    if (choice === "Show") void vscode.commands.executeCommand("claudeSessionMonitor.focus");
  }

  function toast(level: "error" | "warn" | "info", message: string, v: SessionView): void {
    const fn =
      level === "error"
        ? vscode.window.showErrorMessage
        : level === "warn"
          ? vscode.window.showWarningMessage
          : vscode.window.showInformationMessage;
    void fn(plainText(message), "Show", "Transcript").then((choice) => {
      showPanel(choice);
      if (choice === "Transcript") deps.openTranscript(v);
    });
  }

  function nativeNotify(title: string, message: string): void {
    if (!cfg().get<boolean>("nativeNotifications", true)) return;
    if (process.platform !== "darwin") return;
    const esc = (s: string) => s.replace(/["\\\0]/g, " ").replace(/[\r\n]+/g, " ").slice(0, 200);
    const script = `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`;
    execFile("osascript", ["-e", script], { timeout: 4000 }, () => {});
  }

  /** Waiting or your-turn sessions silent for over an hour that hold real memory, at most once an hour. */
  function checkIdleRam(views: SessionView[], now: number): void {
    const threshold = idleRamMb();
    if (!(threshold > 0) || now - lastIdleRamWarn <= 3600) return; // a setting that is no number alerts nothing
    let rss = 0;
    let count = 0;
    for (const v of views) {
      const g = groupOf(v);
      if ((g === "done" || g === "waiting") && now - v.lastActivityMs / 1000 > 3600) {
        const r = deps.resources(v);
        if (r) {
          rss += r.rssMb;
          count++;
        }
      }
    }
    if (count < 2 || rss < threshold) return;
    lastIdleRamWarn = now;
    void vscode.window
      .showInformationMessage(`Agent Sessions: ${count} idle session(s) holding ${fmtMb(rss)} RAM — consider closing finished tabs.`, "Show")
      .then(showPanel);
  }

  /** Runs on the first snapshot as well: it silently seeds sessions that were already stale before monitoring began. */
  function checkStuck(views: SessionView[]): void {
    const mins = stuckMinutes();
    if (mins <= 0) return;
    const now = Date.now() / 1000;
    const present = new Set<string>();
    for (const v of views) {
      present.add(v.key);
      if (groupOf(v) !== "working") {
        stuckNotified.delete(v.key);
        continue;
      }
      // A silent transcript with real CPU load means "still computing", not stuck.
      const r = deps.resources(v);
      const cpuBusy = !!v.runsOn || (!!r && r.cpu >= 5); // the load of another Mac is not known here
      const age = v.lastActivityMs ? now - v.lastActivityMs / 1000 : 0;
      if (!(age > mins * 60) || cpuBusy) {
        stuckNotified.delete(v.key);
        continue;
      }
      // When a provider's first asynchronous snapshot is already stale, remember
      // it without producing a startup alert. Once it becomes active/non-working
      // the sentinel is cleared, so a later real crossing of the threshold can
      // still notify.
      if (!lastSeen.has(v.key)) {
        stuckNotified.add(v.key);
        continue;
      }
      if (stuckNotified.has(v.key)) continue;
      stuckNotified.add(v.key);
      const msg = `${truncate(v.title, 48)} · ${Math.round(age / 60)}m silent`;
      void vscode.window.showWarningMessage(plainText(`⚠️ Possibly stuck: ${msg}`), "Show").then(showPanel);
      nativeNotify(`${providerLabel(v.provider)}: possibly stuck`, msg);
    }
    for (const id of [...stuckNotified]) if (!present.has(id)) stuckNotified.delete(id);
  }

  function detectTransitions(views: SessionView[]): void {
    const present = new Set<string>();
    for (const v of views) {
      present.add(v.key);
      const g = groupOf(v);
      const prev = lastSeen.get(v.key);
      lastSeen.set(v.key, g);

      // A provider may deliver its first snapshot after the panel's first paint.
      // Seed that row silently: only a transition from a state we have actually
      // observed should notify.
      if (!firstPaintDone || prev === undefined) continue;
      if (prev === g) continue;

      if (g === "limited" && notifyLimited()) {
        const reset = v.resetText ? ` (reset ${v.resetText})` : "";
        toast("error", `🔴 ${providerLabel(v.provider)} limited: "${truncate(v.title, 48)}" · ${v.sub}${reset}`, v);
        nativeNotify(`${providerLabel(v.provider)}: limited`, `${truncate(v.title, 48)} · ${v.sub}${reset}`);
      } else if (g === "waiting" && notifyWaiting()) {
        const msg = v.notifMessage ? ` · ${truncate(v.notifMessage, 60)}` : "";
        toast("warn", `🟡 ${providerLabel(v.provider)} waiting: "${truncate(v.title, 48)}"${msg}`, v);
        nativeNotify(`${providerLabel(v.provider)}: waiting for you`, `${truncate(v.title, 48)}${msg}`);
      } else if (g === "done" && notifyDone()) {
        toast("info", `🔵 ${providerLabel(v.provider)} — your turn: "${truncate(v.title, 48)}"`, v);
      }
    }
    for (const id of [...lastSeen.keys()]) if (!present.has(id)) lastSeen.delete(id);
  }

  /**
   * notifyOnClosed: one native notification when a session whose newest observed
   * closing line was ⏳ is now seen with ✅ (finished) or 🟡 (waits for you). Only
   * transitions observed while the extension runs count; a working turn in between
   * keeps the ⏳ it was last seen with.
   */
  function detectClosed(views: SessionView[]): void {
    const notify = notifyClosed();
    const present = new Set<string>();
    for (const v of views) {
      present.add(v.key);
      if (!v.closing) continue;
      const prev = lastClosing.get(v.key);
      lastClosing.set(v.key, v.closing);
      if (!notify || !firstPaintDone || prev?.kind !== "pending") continue;
      if (v.closing.kind === "done") nativeNotify(`✅ ${truncate(v.title, 48)}: finished`, v.closing.text);
      else if (v.closing.kind === "blocked") nativeNotify(`🟡 ${truncate(v.title, 48)}: waits for you`, v.closing.text);
    }
    for (const id of [...lastClosing.keys()]) if (!present.has(id)) lastClosing.delete(id);
  }

  return {
    name: "notifications",
    enabled: () => notifyWaiting() || notifyLimited() || notifyDone() || notifyClosed() || stuckMinutes() > 0 || idleRamMb() > 0 || usagePercent() > 0,
    refresh({ now, allViews }) {
      const { safe } = deps.stages;
      safe("notifications idle memory", () => checkIdleRam(allViews, now));
      safe("notifications stuck", () => checkStuck(allViews)); // before the transitions: it asks which sessions were seen before
      safe("notifications transitions", () => detectTransitions(allViews));
      safe("notifications closing", () => detectClosed(allViews));
      firstPaintDone = true;
    },
    /**
     * Notify once when a gauge crosses the warn threshold, then re-arm only after
     * it drops 5% below it (hysteresis). Dedup is keyed on the gauge key ALONE:
     * g.resetMs drifts by a few hundred ms every poll, so keying the dedup on it
     * meant the guard never matched and the extension re-notified on every poll.
     */
    usage(gauges) {
      const warnPct = usagePercent();
      if (warnPct <= 0) return;
      for (const g of gauges) {
        if (g.pct >= warnPct) {
          if (usageWarned.has(g.key)) continue;
          usageWarned.add(g.key);
          const left = g.resetMs ? ` · resets in ${humanizeAge(Math.max(0, (g.resetMs - Date.now()) / 1000))}` : "";
          const msg = `${g.label} at ${Math.round(g.pct)}%${left}`;
          void vscode.window.showWarningMessage(`⚠️ Claude usage: ${msg}`, "Show").then(showPanel);
          nativeNotify("Claude: usage high", msg);
        } else if (g.pct < warnPct - 5) {
          usageWarned.delete(g.key); // dropped 5% below threshold -> re-arm one notification
        }
      }
    },
  };
}
