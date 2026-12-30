/** The Sessions view: its filters, its badge and what a click on a row does. */
import * as fs from "fs";
import * as vscode from "vscode";
import type { AccountState } from "../kernel/accountState";
import type { Feature, Kernel } from "../kernel/features";
import type { Commands } from "../kernel/router";
import type { TokenUsage } from "../core";
import { OTHER_PROJECT } from "../projects";
import { countProviders, filterProvider } from "../providers/registry";
import { computerOf, providerLabel, type AgentProvider, type ProviderHealth, type SessionView } from "../providers/types";
import { REMOTE_TAB } from "../remoteTabs";
import { buildSessionsPayload, type MachineStrip, type ProjectStrip, type SessionsPayload } from "../sessionsPayload";
import { NEEDS_YOU, groupOf } from "../view";
import { ViewPoster } from "../viewPost";
import { sessionsHtml } from "../webview/sessionsHtml";
import type { BurnFeature } from "./burn";
import type { SessionCloser } from "./closeSession";
import type { SessionOpener } from "./openSession";
import type { FoundSessions } from "./sessions";

export interface SessionsPanelDeps {
  rows(): SessionView[]; // this Mac's sessions
  hidden(v: SessionView): boolean; // closed since the last refresh
  accounts: AccountState;
  opener: SessionOpener;
  closer: Pick<SessionCloser, "closeAway">;
  burn(): Pick<BurnFeature, "shares" | "hogId">;
  tokens(): TokenUsage | null;
  resources(v: SessionView): { cpu: number; rssMb: number } | undefined;
  codexHealth(): ProviderHealth;
  automationNotice(): string | undefined; // Claude Code failed the compatibility check
  refresh(): void;
}

export interface SessionsPanel extends Feature<unknown> {
  workspaceOnly(): boolean;
  checkProviderFilter(): void; // a filter on a provider that was switched off goes back to "all"
  filter(found: FoundSessions): SessionView[]; // the rows the filters leave, which redraw() shows
  redraw(): void;
  commands: Commands;
}

class SessionsView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private readonly poster = new ViewPoster(); // a changed payload only, while the view shows (viewPost.ts)

  constructor(private readonly onAction: (action: string, sessionId: string) => void) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = sessionsHtml();
    view.webview.onDidReceiveMessage((m) => {
      if (m && typeof m.type === "string" && typeof m.id === "string") this.onAction(m.type, m.id);
    });
    this.poster.attach(view);
  }

  update(payload: SessionsPayload): void {
    this.poster.post(payload);
  }

  setBadge(value: number, tooltip: string): void {
    if (this.view) this.view.badge = value > 0 ? { value, tooltip } : undefined;
  }
}

export function sessionsPanel(kernel: Kernel, deps: SessionsPanelDeps): SessionsPanel {
  const { ctx } = kernel;
  const { enabledProviders } = kernel.config;
  const cfg = kernel.host.configuration;
  const { refresh } = deps;
  const savedProviderFilter = ctx.globalState.get<string>("providerFilter", "all");
  let providerFilter: AgentProvider | "all" =
    savedProviderFilter === "claude" || savedProviderFilter === "codex" ? savedProviderFilter : "all";
  let projectFilter = ctx.globalState.get<string>("projectFilter", "all");
  let machineFilter = ctx.globalState.get<string>("machineFilter", "all"); // "all" or a computer's name, which means the same in the windows of all Macs
  let projectStrip: ProjectStrip | null = null;
  let machineStrip: MachineStrip | null = null;
  let needsYouOnly = false;
  let workspaceOnlyOverride: boolean | undefined;
  const workspaceOnly = (): boolean => workspaceOnlyOverride ?? cfg().get<boolean>("workspaceOnly", false);
  let found: Pick<FoundSessions, "shown" | "peer" | "watch"> = { shown: [], peer: null, watch: null };
  let views: SessionView[] = [];

  function onAction(action: string, sessionId: string): void {
    if (action === "filterMachine") {
      machineFilter = sessionId;
      void ctx.globalState.update("machineFilter", machineFilter);
      refresh();
      return;
    }
    if (action === "filterProject") {
      projectFilter = sessionId;
      void ctx.globalState.update("projectFilter", projectFilter);
      refresh();
      return;
    }
    if (action === "filterProvider") {
      if (sessionId === "all" || sessionId === "claude" || sessionId === "codex") {
        providerFilter = sessionId;
        void ctx.globalState.update("providerFilter", providerFilter);
        refresh();
      }
      return;
    }
    const away = found.shown.find((session) => session.key === sessionId && session.machine);
    if (away) {
      if (action === "open") void deps.opener.jumpToSession(away);
      else if (action === "closeAway") void deps.closer.closeAway(away);
      return;
    }
    const v = deps.rows().find((session) => session.key === sessionId);
    if (!v) return;
    if (action === "open") void deps.opener.jumpToSession(v);
    else if (action === "transcript") deps.opener.openTranscript(v);
    else if (action === "resume") deps.opener.resumeInTerminal(v);
    else if (action === "closeAway") void deps.closer.closeAway(v);
    else if (action === "kill") void vscode.commands.executeCommand("claudeSessionMonitor.killProcess", v);
    else if (action === "remove") void vscode.commands.executeCommand("claudeSessionMonitor.removeSession", v);
  }
  const sessionsView = new SessionsView(onAction);
  kernel.host.registerView("claudeSessionMonitor.view", sessionsView);

  function checkProviderFilter(): void {
    if (providerFilter !== "all" && !enabledProviders().includes(providerFilter)) {
      providerFilter = "all";
      void ctx.globalState.update("providerFilter", providerFilter);
    }
  }

  function filter(latest: FoundSessions): SessionView[] {
    const { shown, peer, projectRules } = latest;
    found = latest;
    const known = projectFilter === OTHER_PROJECT || projectRules.some((r) => r.name === projectFilter) || shown.some((v) => v.project === projectFilter);
    if (projectFilter !== "all" && !known) {
      projectFilter = "all";
      void ctx.globalState.update("projectFilter", projectFilter);
    }

    views = filterProvider(shown, providerFilter);
    machineStrip = null;
    if (peer) {
      const { own, others } = peer;
      const names = [own, ...others];
      const filter = names.includes(machineFilter) ? machineFilter : "all";
      machineStrip = { names, counts: Object.fromEntries(names.map((n) => [n, views.filter((v) => computerOf(v, own) === n).length])), filter };
      if (filter !== "all") views = views.filter((v) => computerOf(v, own) === filter);
    }
    projectStrip = null;
    if (projectRules.length) {
      const counts: Record<string, number> = {};
      for (const v of views) counts[v.project ?? OTHER_PROJECT] = (counts[v.project ?? OTHER_PROJECT] ?? 0) + 1;
      const rules = projectRules.map((r) => r.name);
      const named = Object.keys(counts).filter((name) => name !== OTHER_PROJECT && !rules.includes(name)).sort(); // from tab names alone
      projectStrip = { names: [...rules, ...named], counts, filter: projectFilter };
      if (projectFilter !== "all") views = views.filter((v) => (v.project ?? OTHER_PROJECT) === projectFilter);
    }
    if (needsYouOnly) views = views.filter((v) => NEEDS_YOU.includes(groupOf(v)));
    return views;
  }

  function redraw(): void {
    const { peer, watch } = found;
    const shown = found.shown.filter((v) => !deps.hidden(v));
    views = views.filter((v) => !deps.hidden(v));
    const burn = deps.burn();
    const tokenUsage = deps.tokens();
    // Token hog: the biggest 5h consumer, only when it is a meaningful share.
    let hogId: string | null = null;
    if (burn.shares()) {
      hogId = burn.hogId(); // priced and with subagents, so it decides once it is available
    } else if (tokenUsage?.bySession5h) {
      const top = Object.entries(tokenUsage.bySession5h).sort((a, b) => b[1] - a[1])[0];
      if (top && top[1] >= 200_000 && top[1] >= tokenUsage.fiveHour * 0.25) hogId = top[0];
    }
    sessionsView.update(
      buildSessionsPayload(
        views,
        deps.resources,
        tokenUsage,
        hogId,
        [
          needsYouOnly ? "needs-you only" : "",
          providerFilter !== "all" ? providerLabel(providerFilter) : "",
          machineStrip && machineStrip.filter !== "all" ? machineStrip.filter : "",
          projectStrip && projectFilter !== "all" ? projectFilter : "",
        ]
          .filter(Boolean)
          .join(" · "),
        cfg().get<number>("cpuHogThreshold", 60),
        countProviders(shown),
        providerFilter,
        enabledProviders().map((provider) => {
          if (provider === "codex") return deps.codexHealth();
          const notice = deps.automationNotice(); // Claude Code failed the compatibility check
          return { provider: "claude", state: notice ? ("degraded" as const) : ("ready" as const), message: notice, updatedAt: Date.now() / 1000 };
        }),
        peer?.note ?? "",
        deps.accounts.file.accounts.map((a) => a.email),
        views.length
          ? ""
          : enabledProviders().length === 0
            ? "Both providers are disabled. Enable Claude or Codex in Settings."
            : providerFilter !== "all" || needsYouOnly || (machineStrip && machineStrip.filter !== "all") || (projectStrip && projectFilter !== "all")
              ? "No sessions match the active filters."
              : "No recent Claude or Codex sessions. Start one and it will appear here.",
        burn.shares(),
        projectStrip,
        machineStrip,
        watch,
        fs.existsSync(REMOTE_TAB),
      ),
    );
    let badge = 0;
    for (const v of views) {
      if (v.machine) continue; // the window on that Mac counts it
      const g = groupOf(v);
      if (g === "limited" || g === "waiting") badge++;
    }
    sessionsView.setBadge(badge, `${badge} session(s) waiting / limited`);
  }

  return {
    name: "sessions",
    refresh: redraw,
    workspaceOnly,
    checkProviderFilter,
    filter,
    redraw,
    commands: {
      "claudeSessionMonitor.refresh": refresh,
      "claudeSessionMonitor.focus": () => vscode.commands.executeCommand("workbench.view.extension.claudeSessionMonitor"),
      "claudeSessionMonitor.toggleWorkspaceOnly": () => {
        workspaceOnlyOverride = !workspaceOnly();
        vscode.window.showInformationMessage(
          workspaceOnlyOverride
            ? "Agent Sessions: this workspace only."
            : "Agent Sessions: all workspaces.",
        );
        refresh();
      },
      "claudeSessionMonitor.toggleNeedsYouOnly": () => {
        needsYouOnly = !needsYouOnly;
        vscode.window.showInformationMessage(
          needsYouOnly ? "Agent Sessions: needs-you only." : "Agent Sessions: all sessions.",
        );
        refresh();
      },
      "claudeSessionMonitor.toggleProvider": () => {
        const order: Array<AgentProvider | "all"> = ["all", ...enabledProviders()];
        providerFilter = order[(order.indexOf(providerFilter) + 1) % order.length];
        void ctx.globalState.update("providerFilter", providerFilter);
        vscode.window.showInformationMessage(
          providerFilter === "all"
            ? "Agent Sessions: showing Claude and Codex."
            : `Agent Sessions: showing ${providerLabel(providerFilter)} only.`,
        );
        refresh();
      },
    },
  };
}
