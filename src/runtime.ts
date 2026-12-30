/**
 * runtime.ts - puts the shared Claude + Codex session monitor together for one VS Code window: the
 * Sessions table (interactive Claude Code and Codex sessions by live state) and the Usage limits view
 * (the accounts' gauges), both in the Activity Bar sidebar, and what acts on the sessions by itself.
 *
 * Every part is a module in features/ or kernel/ with its own state. This file creates them, hands
 * each the functions of the others it needs, and says what one refresh does. The loader (extension.ts) starts it. Claude state comes from
 * core.ts, Codex metadata and usage from its official app-server and the lifecycle hooks.
 */
import * as path from "path";
import * as vscode from "vscode";
import { ClientPing } from "./clientPing";
import { MONITOR_DIR } from "./core";
import { Dismissals } from "./dismissals";
import { claudeAccounts } from "./features/accounts";
import { autoResumeFeature } from "./features/autoResume";
import { burnFeature } from "./features/burn";
import { sessionCloser } from "./features/closeSession";
import { codexFeature } from "./features/codex";
import { HEALTH_DIR, healthReport } from "./features/healthReport";
import { limitsPanel } from "./features/limitsPanel";
import { notificationsFeature } from "./features/notifications";
import { machineLook, sessionOpener } from "./features/openSession";
import { remoteFeature } from "./features/remote";
import { resourcesFeature } from "./features/resources";
import { restartGuardFeature } from "./features/restartGuard";
import { transcriptScans } from "./features/scans";
import { sessionCommands } from "./features/sessionCommands";
import { sessionList, type FoundSessions } from "./features/sessions";
import { sessionsPanel } from "./features/sessionsPanel";
import { statusBar } from "./features/statusBar";
import { tabAutomation } from "./features/tabAutomation";
import { typingSweep } from "./features/typingSweep";
import { windowReloads } from "./features/windowReload";
import { worksFeature } from "./features/works";
import { AccountState } from "./kernel/accountState";
import { activationLog } from "./kernel/activationLog";
import { tabSessions } from "./kernel/editorTabs";
import { FeatureRegistry, type Kernel } from "./kernel/features";
import { hostGateway } from "./kernel/host";
import { promptTyper } from "./kernel/promptTyping";
import { commandRouter } from "./kernel/router";
import { createScheduler, type Cycle } from "./kernel/scheduler";
import { SessionTerminals } from "./kernel/sessionTerminals";
import { settings } from "./kernel/settings";
import { observerMode } from "./observerMode";
import type { SessionView } from "./providers/types";
import type { ActiveRuntime, Loader } from "./loadRuntime";
import { checkRows } from "./rowCheck";
import { stageGuard } from "./safeStage";

export function activate(ctx: vscode.ExtensionContext, loader: Loader): ActiveRuntime {
  const host = hostGateway(ctx, loader);
  const config = settings(host);
  // An Extension Development Host only reads and shows both panels; dev.enableFeatures lists what it may do besides (observerMode.ts).
  const observer = observerMode({ development: host.development, enableFeatures: config.devFeatures(), notify: host.notify });
  const allowed = observer.featureAllowed;
  const log = activationLog(ctx, host, allowed("sharedFiles"));
  log(`activated: version ${host.version} pid ${process.pid} window ${host.win}`, "activation");
  if (observer.on) log(observer.summary());
  const stages = stageGuard(log); // a refresh stage or feature start that throws is logged and skipped (safeStage.ts)
  const kernel: Kernel = { ctx, host, config, allowed, log };
  const register = commandRouter(ctx);

  // What the features share.
  const accounts = new AccountState(config); // tokens are in SecretStorage, everything else about the logins in here
  const terminals = new SessionTerminals(loader.kept.resumeTerminals);
  const dismissals = new Dismissals(ctx.globalState);
  const rows = (): SessionView[] => sessions.rows();

  const scheduler = createScheduler(kernel, {
    stages,
    cycle,
    switchPanelChanged: () => claude.activeAccount.followActive(true),
    providersChanged(changed) {
      if (changed("claudeSessionMonitor.enableClaude") && !config.claudeEnabled()) {
        autoResume.cancel();
        sweep.stop();
      }
      codex.configChanged(changed);
    },
  });
  const { refresh, disposed } = scheduler;
  const typeIntoFocused = promptTyper(log);
  const sweep = typingSweep(kernel, {
    rows,
    gate: () => automation.gate,
    idleMs: () => automation.probes.idleMs(),
    mayWriteSettings: () => observer.actionAllowed("accountWrites"),
    typeIntoFocused,
  });
  const { sweeping, inThisWindow, rivalLabels } = sweep;

  // The two views and the status bar.
  const inTabs = tabSessions(kernel.host.storage && path.join(kernel.host.storage, "state.vscdb"), ctx.subscriptions);
  const opener = sessionOpener(kernel, { terminals, tabSessions: inTabs, held: () => sessions.held(), listedOn: (key) => sessions.listedOn(key) });
  const scans = transcriptScans(kernel);
  const codex = codexFeature(kernel, { workspaceOnly: () => sessionsView.workspaceOnly(), changed: () => scheduler.request() });
  const resources = resourcesFeature(kernel, () => {
    if (disposed()) return;
    stages.safe("sessions", () => (drawStatusBar(), sessionsView.redraw()));
  });
  const drawStatusBar = statusBar(kernel, { rows, accounts, resources: resources.fresh });
  const client = new ClientPing(() => vscode.commands.executeCommand("setContext", "claudeSessionMonitor.window", true));
  const attached = (): boolean => client.attached();
  const health = healthReport(kernel, {
    stages,
    attached,
    times: () => scheduler.times,
    switches: () => ({ codex, burn, resets: claude.resets, remote, autoResume, continuity: automation.continuity, wake: automation.wake, restartGuard, notifications }),
    guardArmed: () => restartGuard.armed(),
    holds: () => remote.held(),
    openTabs: () => sessions.openTabs(),
    checkRows: () => {
      const machine = machineLook(); // one look for all rows
      return checkRows(rows(), (v) => opener.locate(v, { machine }), opener.clicks);
    },
  });
  const sessions = sessionList(kernel, { stages, accounts, codex, terminals, dismissals, tabSessions: inTabs, recent: scans.recent, workspaceOnly: () => sessionsView.workspaceOnly(), openElsewhere: health.openElsewhere, openTabsChanged: health.write, worksOn: (v) => resources.fresh(v)?.macs ?? [], attached });
  // What was closed leaves the list in the same moment; the refresh after it finds out what became of it.
  const listChanged = (): void => (sessionsView.redraw(), void refresh());
  const closer = sessionCloser(kernel, { tabSessions: inTabs, dismissals, refresh, hide: (v, gone) => (sessions.hide(v, gone), listChanged()) });
  ctx.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs((e) => void (sessions.tabsClosed(e.closed) && listChanged())));
  const sessionsView = sessionsPanel(kernel, {
    rows, accounts, opener, closer, refresh,
    hidden: sessions.hidden,
    burn: () => burn,
    tokens: scans.tokens,
    resources: resources.fresh,
    codexHealth: () => codex.snapshot().health,
    automationNotice: () => automation.gate.notice(),
  });
  const claude = claudeAccounts(kernel, { accounts, kept: loader.kept, observer, usageAlerts: (gauges) => notifications.usage(gauges), pollCodex: () => codex.poll(true), changed: () => limitsView.redraw() });
  const burn = burnFeature(kernel, { rows, show: (payload) => limitsView.updateBurn(payload), open: (v) => void opener.jumpToSession(v) });
  const limitsView = limitsPanel(kernel, {
    stages, rows, accounts, codex,
    tokens: scans.tokens,
    usageNote: claude.usage.note,
    switchPayload: claude.claudeSwitch.payload,
    resetsPayload: claude.resets.payload,
    drawn: drawStatusBar,
    actions: {
      refresh: () => void vscode.commands.executeCommand("claudeSessionMonitor.refreshUsage"),
      switchAccount: (id) => void claude.accountSwitch.switchToAccount(id),
      rotate: () => void vscode.commands.executeCommand("claudeSessionMonitor.switchToBestAccount"),
      use: claude.claudeSwitch.useAccountViaCli,
      exclude: claude.claudeSwitch.setExcludedViaCli,
      useReset: (key, clickedAt) => void claude.resets.use(key, clickedAt),
      burn: burn.action,
    },
  });

  // What acts by itself. Observer mode skips the bridge, the restart guard and the reloads and keeps wakes and continuity disabled.
  const autoResume = autoResumeFeature(kernel, {
    rows,
    sessionResetMs: () => accounts.activeUsage()?.gauges.find((g) => g.key === "session")?.resetMs,
    gate: () => automation.gate,
    sweeping,
    inThisWindow,
    sweep: (queue, cut) => sweep.resume(queue, "autoResume", cut),
    swept: loader.kept.sweptReset,
  });
  const automation = tabAutomation(kernel, { rows, tabSessions: inTabs, observer, autoResumeWanted: autoResume.wanted });
  const remote = remoteFeature(kernel, {
    rows, terminals, register, refresh, disposed, sweeping, rivalLabels, typeIntoFocused, autoResume,
    accounts: claude.accountSwitch.remoteAccounts,
    switchAccount: claude.accountSwitch.remoteSwitch,
    claudeBinary: () => opener.claudeBinary,
    resumeInBackground: (v) => opener.resumeInTerminal(v, { show: false }),
    gate: () => automation.gate,
    dirs: { monitorDir: MONITOR_DIR, healthDir: HEALTH_DIR },
    holdsChanged: health.write,
  });
  const restartGuard = restartGuardFeature(kernel, { idleMs: automation.machineIdleMs, register });
  const notifications = notificationsFeature(kernel, { stages, resources: resources.fresh, openTranscript: opener.openTranscript });

  // One refresh: the background polls it does not wait for, the transcript scans, the sessions, then every feature in panel order.
  const polls = new FeatureRegistry<{ now: number }>(stages);
  const accountPolls = new FeatureRegistry<{ now: number }>(stages);
  const features = new FeatureRegistry<FoundSessions & { views: SessionView[] }>(stages);
  let drawn = (): void => {};
  const sessionsDrawn = new Promise<void>((over) => (drawn = over));
  async function cycle(c: Cycle): Promise<void> {
    sessionsView.checkProviderFilter();
    polls.refresh(c);
    await scans.run(c);
    if (disposed()) return;
    accountPolls.refresh(c);
    const found = await sessions.collect(c);
    if (!found) return;
    features.refresh({ ...found, views: sessionsView.filter(found) });
    drawn();
  }

  // Before anything starts: an id another extension took stops the activation with nothing running.
  const onSession = sessionCommands({ rows, opener, terminals, dismissals, closeTab: closer.closeTab, forgetCollected: sessions.forget, refresh });
  for (const commands of [sessionsView.commands, onSession, sweep.commands, claude.commands, automation.commands]) register(commands);

  ctx.subscriptions.push(polls.register(codex));
  for (const feature of [claude.activeAccount, claude.capture, claude.usage]) accountPolls.register(feature);
  // The bridge sees all windows' tabs, auto-resume only this window's. Each start fails alone: the others and the first refresh still run.
  features.register(sessionsView);
  features.register(worksFeature((payload) => limitsView.updateWorks(payload)));
  const burning = features.register(burn);
  burning.start();
  features.register(claude.resets).start(); // before the limits: they show what it loads
  features.register(limitsView);
  if (allowed("remoteBridge")) features.register(remote).start();
  ctx.subscriptions.push(burning, features.register(autoResume));
  automation.start(features);
  if (allowed("restartGuard")) features.register(restartGuard).start();
  const reloads = windowReloads(kernel, { kept: loader.kept.calmReload, rows, probes: automation.probes, busy: () => automation.wake.busy() || sweeping() });
  for (const reload of reloads) features.register(reload).start();
  if (allowed("sharedFiles")) features.register(closer);
  features.register(notifications);
  features.register(resources);

  // The commands of a feature observer mode keeps off say so instead of "command not found".
  for (const { command, feature } of observer.offCommands()) register({ [command]: () => observer.actionAllowed(feature) });

  health.start();
  const refreshed = new Promise<void>((over) =>
    scheduler.start(() => {
      health.observe();
      over();
    }),
  );
  const firstRefresh = refreshed.then(() => sessionsDrawn);

  // Another build waits for these (runtimeSwitch.ts); whatever else is under way ends by itself or starts anew.
  const underWay: Record<string, () => boolean> = {
    "tab wake": automation.wake.busy,
    continuity: automation.continuity.busy,
    "typing sweep": sweeping,
    "remote command": remote.busy,
    "account switch": claude.accountSwitch.switching,
    "claude-switch run": claude.claudeSwitch.busy,
    "limit reset": claude.resets.busy,
    "window reload": () => reloads.some((reload) => reload.busy()),
  };
  return {
    log,
    busy: () => Object.keys(underWay).filter((what) => underWay[what]()),
    failed: () => [...stages.lastFailures().keys()],
    firstRefresh,
    settled: firstRefresh.then(async () => void (await Promise.all([polls, accountPolls, features].map((registry) => registry.settled())))),
  };
}
