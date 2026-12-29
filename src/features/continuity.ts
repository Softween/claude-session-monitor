/**
 * The continuity channel (continuity.ts) as a kernel feature: show the dormant Claude
 * Code tabs the continuity daemon asks this window for, each in its existing tab, ahead
 * of the limit-stopped tab wakes.
 */
import * as vscode from "vscode";
import type { AutomationGate } from "../automationGate";
import { ContinuityServer, continuityDir, readText, writeTextAtomic } from "../continuity";
import type { TabSessions } from "../editorRecord";
import { claudeTabs, focusTabGroup, isClaudePanelTab, revealTab, windowFocused } from "../kernel/editorTabs";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { livesOn } from "../remoteTabs";
import type { nodeProbes } from "../wakeTabs";

export interface ContinuityFeatureDeps {
  probes: ReturnType<typeof nodeProbes>;
  /** Since the last input on the computer this extension host runs on; in a remote window `probes.idleMs` is the window's own. */
  machineIdleMs(): Promise<number | undefined>;
  gate: AutomationGate;
  tabSessions: TabSessions<vscode.Tab>;
  othersBusy(): boolean; // a limit-stopped tab wake is running
}

export interface ContinuityFeature extends SwitchableFeature<unknown> {
  pending(): boolean; // a request waits or runs
  busy(): boolean; // one runs
}

export function continuityFeature(kernel: Kernel, deps: ContinuityFeatureDeps): ContinuityFeature {
  const { host, config } = kernel;
  let server: ContinuityServer<vscode.TabGroup, vscode.Tab> | undefined;
  const enabled = (): boolean => kernel.allowed("continuity") && config.claudeEnabled() && config.continuity();
  const create = () =>
    new ContinuityServer<vscode.TabGroup, vscode.Tab>({
      ...deps.probes,
      enabled,
      storage: host.storage,
      version: host.version,
      pid: process.pid,
      dir: continuityDir(),
      now: () => Date.now(),
      log: kernel.log,
      read: readText,
      write: writeTextAtomic,
      windowFocused,
      livesOn,
      othersBusy: deps.othersBusy,
      tabs: () => {
        const sids = new Map(claudeTabs(deps.tabSessions).map((t) => [t.tab, t.sid]));
        return vscode.window.tabGroups.all.flatMap((group) =>
          group.tabs.map((tab) => ({ group, tab, label: tab.label, claude: isClaudePanelTab(tab), active: tab.isActive, sid: sids.get(tab) })),
        );
      },
      activeGroup: () => vscode.window.tabGroups.activeTabGroup,
      activeTabOf: (group) => group.activeTab,
      reveal: revealTab,
      focusGroup: focusTabGroup,
      tabsSettled: () => deps.tabSessions.settled,
      closeTab: (tab) => vscode.window.tabGroups.close(tab, true),
      remote: vscode.env.remoteName !== undefined,
      // A remote window's extension host cannot read the keyboard: there only VS Code's own activity flag counts.
      userPresent: async () => {
        if (vscode.env.remoteName) return (vscode.window.state as { active?: boolean }).active === true;
        const idle = await deps.machineIdleMs();
        return idle !== undefined && idle < 60_000;
      },
      gate: deps.gate.wakeGate("continuity"),
    });
  return {
    name: "continuity",
    enabled,
    start() {
      server = create();
    },
    refresh: () => server?.observe(),
    dispose: () => server?.dispose(),
    pending: () => server?.pending() === true,
    busy: () => server?.busy() === true,
  };
}
