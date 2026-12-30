export type AgentProvider = "claude" | "codex";

export type SessionBucket = "limited" | "attention" | "working" | "ended" | "unknown";

/** What stopped a limited session: the 5-hour ("session") limit, the weekly one, one model's own, or a passing API rate limit. */
export type LimitKind = "session" | "weekly" | "model" | "rate";

export type ClosingKind = "done" | "pending" | "blocked";
export interface ClosingStatus { kind: ClosingKind; text: string }
/** Finish time of a ⏳ closing line (epoch ms, null when it names none) and whether it is overdue (closingBuckets.ts). */
export interface ClosingTiming { dueMs: number | null; overdue: boolean }

export interface SessionCapabilities {
  focus: boolean;
  transcript: boolean;
  resume: boolean;
  kill: boolean;
  bulkInput: boolean;
}

export interface SessionHookStatus {
  session_id: string;
  provider?: AgentProvider;
  state: string;
  event?: string;
  ts: number;
  cwd?: string;
  transcript_path?: string;
  permission_mode?: string;
  message?: string;
  notif_type?: string;
  prompt?: string;
  source?: string;
  stop_reason?: string;
  reason?: string;
  model?: string;
  turn_id?: string;
  pid?: number;
}

export interface SessionView {
  /** Provider-qualified identity used by the webview and in-memory registries. */
  key: string;
  provider: AgentProvider;
  sessionId: string;
  title: string;
  /** Claude's own session title (the transcript's ai-title record), the only one that leaves this machine (remote.ts); `title` may be a tab name or prompt text. */
  aiTitle?: string;
  bucket: SessionBucket;
  sub: string;
  detail: string;
  tooltip: string;
  capabilities: SessionCapabilities;
  cwd?: string;
  cwdLabel?: string;
  transcriptPath?: string;
  lastActivityMs: number;
  resetText?: string;
  /** Set on limited Claude rows only. */
  limitKind?: LimitKind;
  permissionMode?: string;
  notifMessage?: string;
  entrypoint?: string;
  pid?: number;
  stale: boolean;
  /** Closing status line of the final assistant message; set only for idle "your turn" sessions while closingStatusMarkers is on. */
  closing?: ClosingStatus;
  /** Set with a ⏳ (pending) closing status only; re-evaluated on every refresh. */
  closingTiming?: ClosingTiming;
  /** The continuity daemon brings this ⏳ or interrupted session on by itself (closingBuckets.ts markFollowed). */
  followed?: boolean;
  /** The process of this ⏳ session ended after that line, or started again: the background command, agent or wake-up it waited for ended with it. */
  waitLost?: boolean;
  model?: string;
  effort?: string;
  tokens?: number;
  tokenScope?: "rolling-5h" | "thread-total";
  matchLabels: string[];
  /** The newest transcript tool_use is AskUserQuestion and no tool_result answered it yet. */
  askPending?: boolean;
  /** Paths and commands of the newest tool calls, oldest first (project tagging). */
  toolRefs?: string[];
  /** The newest prompt text (project tagging fallback). */
  lastPrompt?: string;
  /** Project tag from the claudeSessionMonitor.projects rules (set by the extension). */
  project?: string;
  /** notification_type of the hook's Notification event while that event is the session's newest signal. */
  notifType?: string;
  /** The Cockpit panel hosts the session (providers/cockpit.ts): it is focused through that panel, never through a Claude Code tab. */
  host?: "cockpit";
  /** Account id in the transcript's newest session-owner row (sessionAccounts.ts). */
  ownerId?: string;
  /** Email of the account it runs on (sessionAccounts.ts, codexAccounts.ts); undefined when unknown. Stays on the owner's computers: a remote snapshot masks its own. */
  account?: string;
  /** The computer it runs on, when that is not this one (machines.ts): it is shown here, but only that Mac can open or stop it, which remote-tab asks it to. */
  machine?: string;
  /** Set with `machine` and `runsOn`: that computer's id in macpair and remote-tab. */
  machineId?: string;
  /** Set with `runsOn`: whether a wake-up of the session is still ahead on that computer; undefined when that is not known. */
  wakeAhead?: boolean;
  /** The computer its process runs on while the session is one of this computer's list: its tab is here, or a copy of it (remoteTabs.ts). Only that tab may start it here. */
  runsOn?: string;
  /** The computer whose window has its tab, when it runs here for a tab on another one (remoteTabs.ts ServedTabs). */
  tabOn?: string;
  /** The other computers a command of it works on right now (sshHost.ts): it runs here, the work is done there. */
  worksOn?: string[];
  /** Set when only another window of this computer has its tab: what this window's own list shows for it (null: nothing). */
  here?: SessionView | null;
  /** Plan folder names (docs/workspace/plans/<name>/) its tool calls named, oldest first (works.ts). */
  planRefs?: string[];
}

export interface ProviderGauge {
  key: string;
  label: string;
  pct: number;
  resetMs: number | null;
}

export interface ProviderUsageSnapshot {
  provider: AgentProvider;
  label: string;
  ts: number;
  gauges: ProviderGauge[];
  sevenDayTokens?: number;
  lifetimeTokens?: number;
  note?: string;
  planType?: string; // e.g. "plus" | "pro" | "prolite" when the app-server reports it
}

export type ProviderHealthState = "loading" | "ready" | "setup-required" | "degraded";

export interface ProviderHealth {
  provider: AgentProvider;
  state: ProviderHealthState;
  message?: string;
  updatedAt?: number;
}

export function sessionKey(provider: AgentProvider, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

/** The computer a row belongs to; `own` is the name of this one. */
export function computerOf(v: Pick<SessionView, "machine" | "runsOn">, own: string): string {
  return v.machine ?? v.runsOn ?? own;
}

export function providerLabel(provider: AgentProvider): string {
  return provider === "claude" ? "Claude" : "Codex";
}

export function defaultCapabilities(
  provider: AgentProvider,
  values: Partial<SessionCapabilities> = {},
): SessionCapabilities {
  return {
    focus: true,
    transcript: false,
    resume: true,
    kill: false,
    bulkInput: provider === "claude",
    ...values,
  };
}
