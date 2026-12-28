/** The Usage limits view: the account cards with their gauges, and its Burn, Resets, Activity and Works tabs. */
import * as vscode from "vscode";
import type { BurnPayload } from "../burnPayload";
import type { TokenUsage } from "../core";
import type { AccountState } from "../kernel/accountState";
import type { Feature, Kernel } from "../kernel/features";
import { buildLimitsPayload, decorateCards, isLimitsTab, type LimitsPayload } from "../limitsPayload";
import type { SessionView } from "../providers/types";
import type { StageGuard } from "../safeStage";
import { allBadges, codexNames, displayNames, excludedOf, headerChip, headerGauges, loginState, orderCards, panelFresh, poolSummary, readPanel, readQuotaEngine, renderSwitchActivity, renderSwitchBlock, servesLine, switchInstalled, useTargets, type CardHeader } from "../switchPanel";
import { planPrice } from "../view";
import { ViewPoster } from "../viewPost";
import { limitsHtml } from "../webview/limitsHtml";
import type { WorksPayload } from "../works";
import type { ClaudeSwitchCli } from "./claudeSwitch";
import type { CodexFeature } from "./codex";
import type { ResetsFeature } from "./resets";

/** What a click in the view does; `clickedAt` (epoch ms) lets the page match the answer to the click. */
export interface LimitsActions {
  refresh(): void;
  switchAccount(accountId: string): void;
  rotate(): void;
  use(email: string, clickedAt?: number): void;
  exclude(email: string, excluded: boolean, clickedAt?: number): void;
  useReset(key: string, clickedAt?: number): void;
  burn(action: "open" | "window", value: string): void;
}

export interface LimitsPanelDeps {
  stages: StageGuard;
  actions: LimitsActions;
  rows(): SessionView[]; // this Mac's sessions
  tokens(): TokenUsage | null;
  accounts: AccountState;
  usageNote(): string | null; // honest status when the usage API is degraded
  codex: Pick<CodexFeature, "snapshot" | "accounts">;
  switchPayload: ClaudeSwitchCli["payload"];
  resetsPayload: ResetsFeature["payload"];
  drawn(): void; // the status bar shows the same usage
}

export interface LimitsPanel extends Feature<unknown> {
  redraw(): void;
  updateBurn(payload: BurnPayload): void;
  updateWorks(payload: WorksPayload): void;
}

class LimitsView implements vscode.WebviewViewProvider {
  private readonly poster = new ViewPoster(); // the limits "update" and the Burn tab's "burn", each only when changed and shown (viewPost.ts)

  constructor(
    private readonly actions: LimitsActions,
    private readonly onUi: (key: string, value: unknown) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    view.webview.html = limitsHtml();
    view.webview.onDidReceiveMessage((m) => {
      if (m && m.type === "refresh") this.actions.refresh();
      else if (m && m.type === "switchAccount" && typeof m.id === "string") this.actions.switchAccount(m.id);
      else if (m && m.type === "rotateBest") this.actions.rotate();
      else if (m && m.type === "useAccount" && typeof m.email === "string") this.actions.use(m.email, typeof m.at === "number" ? m.at : undefined);
      else if (m && m.type === "setUi" && typeof m.key === "string") this.onUi(m.key, m.value);
      else if (m && m.type === "setExcluded" && typeof m.email === "string" && typeof m.excluded === "boolean") this.actions.exclude(m.email, m.excluded, typeof m.at === "number" ? m.at : undefined);
      else if (m && m.type === "useReset" && typeof m.key === "string") this.actions.useReset(m.key, typeof m.at === "number" ? m.at : undefined);
      else if (m && m.type === "burnWindow" && typeof m.ms === "number" && Number.isFinite(m.ms) && m.ms > 0) this.actions.burn("window", String(m.ms));
      else if (m && m.type === "openSession" && typeof m.id === "string" && m.id !== "") this.actions.burn("open", m.id);
    });
    this.poster.attach(view);
  }

  update(payload: LimitsPayload): void {
    this.poster.post(payload);
  }

  /** The Burn tab's ranking, every few seconds; posted as type "burn" beside the limits "update". */
  updateBurn(payload: BurnPayload): void {
    this.poster.post({ ...payload, type: "burn" });
  }

  /** The Works tab's plans, every few seconds; posted as type "works" beside the limits "update". */
  updateWorks(payload: WorksPayload): void {
    this.poster.post({ ...payload, type: "works" });
  }
}

export function limitsPanel(kernel: Kernel, deps: LimitsPanelDeps): LimitsPanel {
  const { ctx } = kernel;
  const { claudeEnabled, codexEnabled, enabledProviders, showTokenStats, planLabels } = kernel.config;
  const { accounts } = deps;
  const limitsView = new LimitsView(deps.actions, (key, value) => {
    if (key === "tab" && isLimitsTab(value)) void ctx.workspaceState.update("csm.limitsTab", value);
    else if (key === "expandedAccounts" && value && typeof value === "object") void ctx.workspaceState.update("csm.expandedAccounts", value);
  });
  kernel.host.registerView("claudeSessionMonitor.limits", limitsView);
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeSessionMonitor.showTokenStats")) redraw();
    }),
  );

  function redraw(): void {
    try {
      const c = accounts.current();
      const payload = buildLimitsPayload(
          deps.rows(),
          deps.tokens(),
          c.usage,
          deps.usageNote(),
          c,
          codexEnabled() ? deps.codex.snapshot() : null,
          enabledProviders(),
          planLabels(),
          showTokenStats(),
          codexEnabled() ? deps.codex.accounts() : undefined,
      );
      const installed = switchInstalled(); // without claude-switch: no block, no badges, the generic cards
      const panel = installed ? readPanel() : null;
      const fresh = panelFresh(panel, Date.now());
      const savedTab = ctx.workspaceState.get<unknown>("csm.limitsTab");
      const emailById = new Map(payload.accounts.map((a) => [a.id, a.email] as const));
      let providers = decorateCards(payload.providers).map((p) => ({ ...p, email: p.accountId ? emailById.get(p.accountId) ?? p.label.replace(/^Claude · /, "") : p.label.replace(/^(Claude|Codex) · /, "") }));
      if (fresh) {
        providers = orderCards(providers, panel, (p) => planPrice(p.plan));
        const claudeNames = displayNames(providers.filter((p) => p.provider === "claude").map((p) => p.email ?? p.label));
        const codexRows = codexNames(providers.filter((p) => p.provider === "codex").map((p) => p.label));
        let ci = 0;
        let xi = 0;
        const badges = allBadges(panel);
        providers = providers.map((p) => {
          const email = p.email ?? p.label;
          const b = p.provider === "claude" ? badges[email] ?? {} : {};
          const hdr: CardHeader = {
            ...(b.rank !== undefined ? { rank: b.rank } : {}),
            name: p.provider === "claude" ? claudeNames[ci++] : codexRows[xi++],
            ...headerChip({ active: p.provider === "claude" && p.active, ...(p.provider === "claude" ? loginState(panel, email, !!p.loginNeeded) : { loginNeeded: !!p.loginNeeded }), excluded: p.provider === "claude" ? excludedOf(panel, email) : undefined, gauges: p.official ? p.gauges : [] }),
            ...(p.provider === "claude" && servesLine(panel, email, "mythos") ? { mythos: true } : {}),
            gauges: headerGauges(p.official ? p.gauges : []),
          };
          return { ...p, hdr };
        });
      }
      limitsView.update({
        ...payload,
        providers,
        switchHtml: installed ? renderSwitchBlock(panel, Date.now(), accounts.newestReadingSec(), readQuotaEngine()) : undefined,
        switchActivity: renderSwitchActivity(panel, Date.now()) ?? undefined, // panel is null without claude-switch
        switchBadges: allBadges(panel),
        panelFresh: fresh,
        pool: fresh ? poolSummary(providers, planPrice) : undefined,
        showTokenStats: showTokenStats(),
        burnOn: claudeEnabled(),
        ui: { tab: isLimitsTab(savedTab) ? savedTab : "accounts", expandedAccounts: ctx.workspaceState.get<Record<string, boolean>>("csm.expandedAccounts", {}) },
        useEmails: fresh ? useTargets(panel) : [],
        ...deps.switchPayload(),
        ...(installed && claudeEnabled() ? { resets: deps.resetsPayload(providers) } : {}),
      });
      deps.drawn();
    } catch (e) {
      deps.stages.fail("limits", e);
    }
  }

  return {
    name: "limits",
    refresh: redraw,
    redraw,
    updateBurn: (payload) => limitsView.updateBurn(payload),
    updateWorks: (payload) => limitsView.updateWorks(payload),
  };
}
