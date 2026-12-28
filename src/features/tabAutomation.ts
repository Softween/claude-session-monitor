/**
 * What acts on this window's tabs without a click: the gate every tab automation asks right
 * before it shows or moves a tab or types (automationGate.ts), the wake of limit-stopped
 * tabs and the continuity channel.
 */
import * as os from "os";
import * as vscode from "vscode";
import type { TabSessions } from "../editorRecord";
import { AutomationGate, CLAUDE_CODE_ID, readPulseStage, type Automation } from "../automationGate";
import type { FeatureRegistry, Kernel } from "../kernel/features";
import type { Commands } from "../kernel/router";
import type { ObserverMode } from "../observerMode";
import type { SessionView } from "../providers/types";
import { remoteFlag } from "../remoteBridge";
import { nodeProbes, summaryText } from "../wakeTabs";
import { WindowIdle } from "../windowIdle";
import { continuityFeature } from "./continuity";
import { wakeFeature } from "./wake";

export interface TabAutomationDeps {
  rows(): SessionView[]; // this Mac's sessions
  tabSessions: TabSessions<vscode.Tab>;
  observer: Pick<ObserverMode, "actionAllowed">;
  autoResumeWanted(): boolean;
}

/** The idle time in a remote window: since the window was last used, not since the last input on the computer this extension host runs on. */
function windowIdleMs(ctx: vscode.ExtensionContext): () => Promise<number> {
  const idle = new WindowIdle(() => vscode.window.state, () => Date.now());
  ctx.subscriptions.push(vscode.window.onDidChangeWindowState(() => idle.observe()));
  return async () => idle.idleMs();
}

export function tabAutomation(kernel: Kernel, deps: TabAutomationDeps) {
  const { config, host, log } = kernel;
  const { claudeEnabled } = config;
  const machine = nodeProbes();
  const probes = vscode.env.remoteName ? { ...machine, idleMs: windowIdleMs(kernel.ctx) } : machine;
  // Every tab automation asks this gate right before it shows or moves a tab or types (automationGate.ts).
  const automationOn: Record<Automation, () => boolean> = {
    wake: config.wake,
    continuity: config.continuity,
    autoResume: () => deps.autoResumeWanted(),
    typingSweep: () => true,
    remoteTyping: () => remoteFlag("remote.typeFallback"),
  };
  const gate = new AutomationGate({
    log,
    now: () => Date.now(),
    masterOn: config.tabAutomation,
    featureOn: (a) => claudeEnabled() && automationOn[a](),
    totalMemory: () => os.totalmem(),
    loadPerCore: () => os.loadavg()[0] / os.cpus().length,
    pressureLevel: probes.pressureLevel,
    pulseStage: () => readPulseStage(Date.now()),
    claudeCode: () => host.extensionInfo(CLAUDE_CODE_ID),
    commands: host.commands,
    tabViews: host.tabViews,
    claudeTitles: () => deps.rows().filter((v) => v.provider === "claude").map((v) => v.title),
  });
  void gate.checkCompat();
  const wake = wakeFeature(kernel, {
    probes,
    gate,
    titleOf: (sid) => deps.rows().find((v) => v.provider === "claude" && v.sessionId === sid)?.title,
    yieldTo: () => continuity.pending(),
  });
  const continuity = continuityFeature(kernel, { probes, machineIdleMs: machine.idleMs, gate, tabSessions: deps.tabSessions, othersBusy: wake.busy });

  const commands: Commands = {
    "claudeSessionMonitor.wakeDeadTabsNow": async () => {
      const run = deps.observer.actionAllowed("wake") ? wake.runNow() : undefined;
      if (run) vscode.window.showInformationMessage(summaryText(await run));
    },
  };

  return {
    gate,
    probes,
    machineIdleMs: machine.idleMs, // of this computer; in a remote window `probes.idleMs` is the window's own
    wake,
    continuity,
    commands,
    /** Wake starts first, but continuity has priority on each refresh. */
    start(features: FeatureRegistry<never>): void {
      const channel = features.register(continuity);
      const waking = features.register(wake);
      kernel.ctx.subscriptions.push(
        vscode.extensions.onDidChange(() => void gate.checkCompat()), // a Claude Code update
        vscode.workspace.onDidChangeConfiguration((e) => {
          gate.configChanged((setting) => e.affectsConfiguration(setting));
          // Turning the wake on starts it without a restart (start() does nothing while it is off).
          if (e.affectsConfiguration("claudeSessionMonitor.wakeDeadTabs") || e.affectsConfiguration("claudeSessionMonitor.enableClaude")) {
            waking.start("configuration");
          }
        }),
      );
      waking.start();
      channel.start();
      kernel.ctx.subscriptions.push(waking, channel);
    },
  };
}
