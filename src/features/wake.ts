/**
 * Tab wakes (wakeTabs.ts) as a kernel feature: after a restart, show each limit-stopped
 * Claude Code tab once so its process runs again. Start it before the first refresh,
 * which updates its registry.
 */
import * as vscode from "vscode";
import type { AutomationGate } from "../automationGate";
import { isClaudePanelTab, restoreTabs, snapshotTabs, type TabMemo } from "../kernel/editorTabs";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { TabWaker, type WakeSummary, type nodeProbes } from "../wakeTabs";

export interface WakeFeatureDeps {
  probes: ReturnType<typeof nodeProbes>;
  gate: AutomationGate;
  titleOf(sessionId: string): string | undefined; // the title of a listed Claude session
  yieldTo(): boolean; // a continuity request goes first
}

export interface WakeFeature extends SwitchableFeature<unknown> {
  busy(): boolean; // a wake is running
  runNow(): Promise<WakeSummary> | undefined; // undefined: the feature did not start
}

export function wakeFeature(kernel: Kernel, deps: WakeFeatureDeps): WakeFeature {
  const { ctx, host, config } = kernel;
  let waker: TabWaker<TabMemo> | undefined;
  const enabled = (): boolean => kernel.allowed("wake") && config.claudeEnabled() && config.wake();
  const create = () =>
    new TabWaker<TabMemo>({
      ...deps.probes,
      enabled,
      store: ctx.workspaceState,
      log: kernel.log,
      now: () => Date.now(),
      hostPid: process.pid,
      titleOf: deps.titleOf,
      windowFocused: () => vscode.window.state.focused,
      commandExists: async (id) => (await host.commands()).includes(id),
      executeCommand: (id, ...args) => vscode.commands.executeCommand(id, ...args),
      snapshotTabs,
      activeTab: () => vscode.window.tabGroups.activeTabGroup.activeTab,
      activeClaudeLabel: () => {
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        return tab && isClaudePanelTab(tab) ? tab.label : undefined;
      },
      restoreTabs,
      claudeTabLabels: () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isClaudePanelTab).map((t) => t.label)),
      yieldTo: deps.yieldTo,
      gate: deps.gate.wakeGate("wake"),
    });
  return {
    name: "tab wake",
    enabled,
    start(reason) {
      if (reason === "configuration") return waker?.start(true);
      waker = create();
      ctx.subscriptions.push(
        vscode.window.tabGroups.onDidChangeTabs((e) => {
          for (const t of e.closed) if (isClaudePanelTab(t)) waker?.tabClosed(t.label);
        }),
      );
      waker.start();
    },
    refresh: () => waker?.observe(),
    dispose: () => waker?.dispose(),
    busy: () => waker?.isBusy() === true,
    runNow: () => waker?.runNow(),
  };
}
