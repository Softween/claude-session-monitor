/** limitsPayload.ts - what the Usage limits view is sent: the gauges, one card per login, the sessions at a limit and the token tables. No vscode import. */
import * as os from "os";
import { keeperWaiting } from "./cliVault";
import { gaugeColumn } from "./compact";
import { parseResetToEpoch, readLimits, readLimitsHistory, type TokenUsage } from "./core";
import type { CodexAccountsCtx } from "./features/codex";
import type { AccountCtx, OfficialUsage } from "./kernel/accountState";
import type { CodexProviderSnapshot } from "./providers/codex";
import type { AgentProvider, ProviderHealth, ProviderUsageSnapshot, SessionView } from "./providers/types";
import type { ResetsPayload } from "./resets";
import { pickBestAccount } from "./rotation";
import type { CardHeader, PoolSummary } from "./switchPanel";
import {
  clampPct,
  codexPlanLabel,
  computeBurnEta,
  estimateCostUsd,
  filterHistoryForAccount,
  normPct,
  normResetMs,
  shortModelName,
  topSessionRows,
  type AccountView,
  type BurnEta,
  type SessionTokenRow,
} from "./view";

interface Gauge {
  key: string;
  label: string;
  pct: number | null;
  resetMs: number | null;
}

interface LimitedHit {
  provider: AgentProvider;
  title: string;
  sub: string;
  resetText?: string;
  resetMs: number | null;
}

interface ModelRow {
  name: string;
  tokens: number;
  pct: number;
  cost: number | null; // null = model not publicly priced
}

interface UsageProviderCard {
  id: string; // unique per card: "codex", "claude" or "claude:<accountId>"
  provider: AgentProvider;
  label: string;
  plan: string | null; // "$200 Max", "$100 Pro Lite"… (planLabels setting or detected tier)
  active: boolean; // Claude: this account is the current login (green dot)
  ts: number | null;
  official: boolean;
  gauges: Gauge[];
  note: string | null;
  sevenDayTokens: number | null;
  lifetimeTokens: number | null;
  accountId?: string; // Claude account card: clicking its name switches Claude Code to it
  best?: boolean; // Claude account card: the account with the most headroom
  cols?: { session?: Gauge; weekly?: Gauge; fable?: Gauge }; // grid cells (see compact.ts)
  loginNeeded?: boolean; // note says the token is expired/revoked
  email?: string; // Claude account card: the login email (label may be shortened)
  hdr?: CardHeader; // one-line collapsible header (claude-switch panel fresh)
}

/** Add grid cells and the login flag to every card. */
export function decorateCards(providers: UsageProviderCard[]): UsageProviderCard[] {
  return providers.map((p) => {
    const cols: NonNullable<UsageProviderCard["cols"]> = {};
    for (const g of p.official ? p.gauges : []) {
      const c = gaugeColumn(g.key);
      if (c && !cols[c]) cols[c] = g;
    }
    return { ...p, cols, loginNeeded: /^token (expired|revoked)/.test(p.note ?? "") };
  });
}

export interface LimitsPayload {
  type: "update";
  ts: number | null;
  model: string | null;
  official: boolean; // true only when real 5h/7d gauges are available (terminal status line)
  gauges: Gauge[];
  limited: LimitedHit[]; // reactive: sessions that actually hit a limit (from transcripts)
  tokens: TokenUsage | null; // rolling 5h / 7d token usage (proxy for limit pressure)
  eta: BurnEta | null; // burn-rate projection for the 5h window
  models: ModelRow[]; // 7d token share per model (+ rough cost where priced)
  sessions: SessionTokenRow[]; // top 5h token consumers per session (this machine)
  accounts: AccountView[]; // known Claude logins ([] until 2+ accounts are known)
  accountNote: string | null; // honesty note when a non-active account is displayed
  usageNote: string | null; // honest status when the usage API is degraded
  providers: UsageProviderCard[];
  switchHtml?: string; // claude-switch status lines, rendered host-side by switchPanel.ts
  switchActivity?: { count: number; html: string }; // Activity tab: claude-switch's latest events (fresh panel only)
  switchBadges?: Record<string, { rank?: number; loginNeeded?: string }>; // by account email
  showTokenStats?: boolean; // render the Tokens row + Models block (claudeSessionMonitor.showTokenStats)
  panelFresh?: boolean; // claude-switch owns switching: simplified cards, no Rotate
  pool?: PoolSummary; // the table's "all accounts" row (fresh panel, 2+ Claude logins)
  ui?: { tab: LimitsTab; expandedAccounts: Record<string, boolean> }; // persisted in workspaceState
  useEmails?: string[]; // non-active accounts the panel can switch to
  usePending?: string; // email `claude-switch use` is switching to right now (until it exits or the 90 s UI timeout)
  useResult?: { email: string; at: number; ok: boolean; text: string; running?: boolean }; // last finished `use` (at = its click time), shown for a few seconds; running: past the UI timeout, until it exits
  skipFailed?: { email: string; at: number }; // last skip box change claude-switch did not apply (at = its click time): the webview drops its optimistic state
  resets?: ResetsPayload; // Resets tab (claude-switch installed only)
  burnOn?: boolean; // Burn tab (Claude enabled): there before its first ranking arrives
}

/** The Usage Limits view's bottom tabs; Burn needs Claude, Resets and Activity need claude-switch, Works a plans folder (works.ts). */
const LIMITS_TABS = ["accounts", "burn", "resets", "activity", "works"] as const;
type LimitsTab = (typeof LIMITS_TABS)[number];
export const isLimitsTab = (v: unknown): v is LimitsTab => (LIMITS_TABS as readonly unknown[]).includes(v);

function codexUsageCard(
  id: string,
  label: string,
  plan: string | null,
  usage: ProviderUsageSnapshot | null | undefined,
  health: ProviderHealth | null | undefined,
  email?: string,
): UsageProviderCard {
  return {
    id,
    provider: "codex",
    label,
    plan,
    active: false,
    ts: usage?.ts ?? null,
    official: !!usage,
    gauges: usage?.gauges.map((g) => ({ key: g.key, label: g.label, pct: g.pct, resetMs: g.resetMs })) ?? [],
    note:
      usage?.note ??
      (health?.state === "degraded" ? health.message ?? null : null) ??
      (!usage ? "Codex account usage is not available yet." : null),
    sevenDayTokens: usage?.sevenDayTokens ?? null,
    lifetimeTokens: usage?.lifetimeTokens ?? null,
    ...(email ? { email } : {}),
  };
}

export function buildLimitsPayload(
  views: SessionView[],
  tokens: TokenUsage | null,
  officialUsage: OfficialUsage | null, // usage of the SELECTED account
  usageNote: string | null = null,
  acctCtx: AccountCtx | null = null,
  codexSnapshot: CodexProviderSnapshot | null = null,
  enabledProviders: ReadonlyArray<AgentProvider> = ["claude"],
  planLabels: Record<string, string> = {},
  showTokenStats = false,
  codexAccounts: CodexAccountsCtx = { mainEmail: null, extras: [] },
): LimitsPayload {
  const now = Date.now() / 1000;
  const gauges: Gauge[] = [];
  let model: string | null = null;
  let ts: number | null = null;
  const selectedIsActive = !acctCtx || acctCtx.selectedId === acctCtx.activeId;

  if (officialUsage && officialUsage.gauges.length) {
    ts = officialUsage.ts;
    for (const g of officialUsage.gauges) gauges.push({ key: g.key, label: g.label, pct: g.pct, resetMs: g.resetMs });
  } else if (selectedIsActive) {
    // Fallback: limits.json written by a terminal status line (if present).
    // It always describes the active login, so never use it for another account.
    const lim = readLimits();
    if (lim) {
      ts = lim.ts ?? null;
      model = lim.model ?? null;
      gauges.push({ key: "5h", label: "Session (5h)", pct: normPct(lim.fh), resetMs: normResetMs(lim.fh_reset) });
      gauges.push({ key: "7d", label: "Weekly (7d)", pct: normPct(lim.sd), resetMs: normResetMs(lim.sd_reset) });
      if (lim.sds != null)
        gauges.push({ key: "7d-sonnet", label: "Weekly · Sonnet", pct: normPct(lim.sds), resetMs: normResetMs(lim.sds_reset) });
    }
  }

  const official = gauges.some((g) => g.pct != null);
  // Extension-written points are always percent scale; statusline points may be 0-1.
  const history = filterHistoryForAccount(readLimitsHistory(240), acctCtx?.selectedId ?? null, selectedIsActive).map(
    (p) => ({
      t: typeof p.ts === "number" ? p.ts * 1000 : 0,
      fh: p.src === "ext" ? clampPct(p.fh) : normPct(p.fh),
      sd: p.src === "ext" ? clampPct(p.sd) : normPct(p.sd),
    }),
  );
  const limited: LimitedHit[] = views
    .filter((v) => v.bucket === "limited")
    .map((v) => {
      const e = v.resetText ? parseResetToEpoch(v.resetText, now) : undefined;
      return {
        provider: v.provider,
        title: v.title,
        sub: v.sub,
        resetText: v.resetText,
        resetMs: e ? e * 1000 : null,
      };
    });

  const g5 = gauges.find((g) => g.key === "session" || g.key === "5h");
  const eta = computeBurnEta(history, g5?.pct ?? null, g5?.resetMs ?? null, Date.now());

  let models: ModelRow[] = [];
  if (showTokenStats && tokens?.byModel7d) {
    const entries = Object.entries(tokens.byModel7d).sort((a, b) => b[1].tokens - a[1].tokens);
    const total = entries.reduce((s, [, m]) => s + m.tokens, 0) || 1;
    models = entries.slice(0, 6).map(([id, m]) => ({
      name: shortModelName(id),
      tokens: m.tokens,
      pct: Math.round((m.tokens / total) * 100),
      cost: estimateCostUsd(m, id),
    }));
  }

  let sessions: SessionTokenRow[] = [];
  if (tokens?.bySession5h) {
    const titles = new Map(views.map((v) => [v.sessionId, v.title]));
    sessions = topSessionRows(tokens.bySession5h, titles, tokens.fiveHour);
  }

  let accountNote: string | null = null;
  if (acctCtx && !selectedIsActive) {
    if (acctCtx.selectedStale) {
      accountNote =
        "this account is not the active login and its stored token has expired — showing last-known data; log in with Claude Code once to refresh";
    } else if (!official) {
      accountNote = "no usage data captured for this account yet — it appears after its first background fetch";
    } else {
      accountNote = "not the active login — refreshed in the background with its stored token";
    }
  }

  const providers: UsageProviderCard[] = [];
  if (enabledProviders.includes("claude")) {
    const unavailable =
      !official && !usageNote && !accountNote
        ? 'Official Claude usage unavailable (macOS keychain access to "Claude Code-credentials" is required).'
        : null;
    const selectedNote = accountNote ?? (selectedIsActive ? usageNote : null) ?? unavailable;
    if (acctCtx && acctCtx.accounts.length) {
      // Every known login gets its own card so the panel shows all accounts at
      // once. The selected (active) account carries the live gauges; the others
      // show their last background fetch.
      const bestId = pickBestAccount(acctCtx.accounts)?.id;
      for (const a of acctCtx.accounts) {
        const isSel = a.id === acctCtx.selectedId;
        const aGauges = isSel ? gauges : a.gauges;
        const aOfficial = aGauges.some((g) => g.pct != null);
        let note: string | null;
        if (isSel) note = selectedNote;
        else if (keeperWaiting.has(a.id)) note = "waiting for claude-switch keeper";
        else if (a.needsLogin) note = "token revoked — log in with Claude Code once";
        else if (a.stale) note = "token expired — last-known data; log in with Claude Code once to refresh";
        else if (!aOfficial) note = "no usage data yet — appears after the first background fetch";
        else note = null;
        providers.push({
          id: `claude:${a.id}`,
          provider: "claude",
          label: `Claude · ${a.label}`,
          plan: a.plan,
          active: a.id === acctCtx.activeId,
          ts: isSel ? ts : a.ts,
          official: aOfficial,
          gauges: aGauges,
          note,
          sevenDayTokens: null,
          lifetimeTokens: null,
          accountId: a.id,
          best: a.id === bestId,
        });
      }
    } else {
      providers.push({
        id: "claude",
        provider: "claude",
        label: "Claude",
        plan: planLabels["claude"] ?? null,
        active: true,
        ts,
        official,
        gauges,
        note: selectedNote,
        sevenDayTokens: tokens?.sevenDay ?? null,
        lifetimeTokens: null,
      });
    }
  }
  if (enabledProviders.includes("codex")) {
    const usage = codexSnapshot?.usage;
    const many = codexAccounts.extras.length > 0;
    const mainEmail = many ? codexAccounts.mainEmail ?? undefined : undefined;
    providers.push(
      codexUsageCard(
        "codex",
        mainEmail ? `Codex · ${mainEmail}` : "Codex",
        planLabels["codex"] ?? codexPlanLabel(usage?.planType) ?? null,
        usage,
        codexSnapshot?.health,
        mainEmail,
      ),
    );
    for (const x of codexAccounts.extras) {
      const name = x.email ?? x.home.replace(os.homedir(), "~");
      providers.push(
        codexUsageCard(
          `codex:${x.home}`,
          `Codex · ${name}`,
          codexPlanLabel(x.usage?.planType) ?? null, // planLabels emails name Claude plans, never a Codex seat
          x.usage,
          x.health,
          x.email ?? undefined,
        ),
      );
    }
  }

  return {
    type: "update",
    ts,
    model,
    official,
    gauges,
    limited,
    tokens,
    eta,
    models,
    sessions,
    accounts: acctCtx?.accounts ?? [],
    accountNote,
    // API-status notes describe the ACTIVE login's fetch loop; suppress them
    // while another account is displayed so they cannot be misattributed.
    usageNote: selectedIsActive ? usageNote : null,
    providers,
  };
}
