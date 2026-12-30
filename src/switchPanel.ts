// Read-only feed from ~/.claude/bin/claude-switch: panel.json in the same state
// dir as the vault. Pure helpers (no vscode import) so they are unit-tested; the
// extension host renders the block and the webview only injects the HTML.
// claude-switch is an optional local CLI: every surface of it (this block, the
// badges, the shared vault, `use` and `tick`) is gated on switchInstalled().
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AccountInfo, AccountsFile } from "./core";

export const SWITCH_CLI = path.join(os.homedir(), ".claude", "bin", "claude-switch");
export const SWITCH_STATE_DIR = path.join(os.homedir(), ".claude", "state", "claude-switch");
export const SWITCH_PANEL_FILE = path.join(SWITCH_STATE_DIR, "panel.json");
export const PANEL_STALE_SEC = 600;
/** ~/.claude/bin/quota_engine.py's decision (model-router runs it every 15 min); its consumers ignore it after an hour. */
export const QUOTA_ENGINE_FILE = path.join(os.homedir(), ".claude", "state", "quota-engine", "state.json");
export const QUOTA_ENGINE_STALE_SEC = 3600;
const MAX_EVENTS = 8;

/** True when the claude-switch CLI is installed (the one detection point for every claude-switch surface). */
export function switchInstalled(cli: string = SWITCH_CLI): boolean {
  return fs.existsSync(cli);
}

export interface PanelAccount {
  uuid?: string;
  email: string;
  rank?: number;
  needsLogin?: boolean;
  needsLoginReason?: string | null;
  blocked?: string | null; // claude-switch's block reason (e.g. "billing"): its usage API refuses the organization
  excluded?: boolean; // claude-switch never switches to it (the panel's skip box); absent on older CLIs = false
  lines?: string[] | null; // flagship model lines its /v1/models list served (e.g. "mythos"); null = never read
}
export interface PanelEvent { ts: number; kind: string; text: string }
export interface SwitchPanel {
  v: 1;
  ts: number;
  active?: { uuid?: string; email?: string };
  priority?: string[];
  paused?: boolean;
  breaker?: { open?: boolean; count?: number; max?: number };
  lastSwitch?: { from?: string; to?: string; ts?: number; reason?: string } | null;
  nextHint?: string;
  accounts?: PanelAccount[];
  events?: PanelEvent[];
  health?: { offline?: { count1h?: number; last?: number | null } }; // log-tail counters (last = epoch seconds)
}

/** Parsed panel, or null when missing, unparsable or not schema v1. */
export function readPanel(file: string = SWITCH_PANEL_FILE): SwitchPanel | null {
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as SwitchPanel;
    return p && typeof p === "object" && p.v === 1 && typeof p.ts === "number" ? p : null;
  } catch {
    return null;
  }
}

/** The quota engine's level: -1 tight, 0 normal, 1 spare, 2 plenty; m = how many times today's pace the pool carries for
 * 7 days without a stop. Null when missing or unparsable. */
export interface QuotaEngine { level: number; at: number; m?: number | null; demand?: number }
export function readQuotaEngine(file: string = QUOTA_ENGINE_FILE): QuotaEngine | null {
  try {
    const q = JSON.parse(fs.readFileSync(file, "utf8")) as QuotaEngine;
    return q && typeof q.level === "number" && typeof q.at === "number" ? q : null;
  } catch {
    return null;
  }
}

const QUOTA_LEVELS: Record<number, [string, string, string]> = {
  [-1]: ["tight", "today's pace would stop us", "main model Opus"],
  0: ["normal", "", "effort as set"],
  1: ["spare", "", "effort +1"],
  2: ["plenty", "", "effort +1, Fable on"],
};

/** The quota engine line under the claude-switch status; empty while the engine's file is missing or over an hour old. */
export function quotaEngineLine(q: QuotaEngine | null, nowMs: number): string {
  if (!q || nowMs / 1000 - q.at > QUOTA_ENGINE_STALE_SEC) return "";
  const [name, why, effect] = QUOTA_LEVELS[q.level] ?? QUOTA_LEVELS[0];
  const fits = typeof q.m === "number" ? `pool carries ${q.m.toFixed(2)}x today's pace` : "pace not measured yet";
  const text = ["quota", `${name} (${q.level > 0 ? "+" : ""}${q.level})`, why || fits, effect].join(" · ");
  const tone = q.level < 0 ? " sw-q-tight" : q.level > 0 ? " sw-q-up" : "";
  return `<div class="swline sw-hint${tone}" data-testid="csm-quota-engine">${esc(text)}</div>`;
}

/** The panel only while the CLI is installed: a leftover panel.json alone never counts. */
export function installedPanel(cli: string = SWITCH_CLI, file: string = SWITCH_PANEL_FILE): SwitchPanel | null {
  return switchInstalled(cli) ? readPanel(file) : null;
}

/** Age of the panel in seconds (never negative). */
export function panelAge(panel: SwitchPanel, nowMs: number): number {
  return Math.max(0, Math.round(nowMs / 1000 - panel.ts));
}

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const cls = (k: string): string => `sw-${k.replace(/[^A-Za-z0-9_-]/g, "")}`;
const hhmm = (tsSec: number): string => {
  const d = new Date(tsSec * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const ageText = (sec: number): string => (sec < 90 ? `${sec}s` : `${Math.round(sec / 60)} min`);
export const OFFLINE_WINDOW_SEC = 900;

/** The offline line: claude-switch logged a network failure in the last OFFLINE_WINDOW_SEC and no reading arrived after it. */
export function offlineLine(panel: SwitchPanel, nowMs: number, lastReadSec?: number): string {
  const last = panel.health?.offline?.last;
  if (typeof last !== "number" || nowMs / 1000 - last > OFFLINE_WINDOW_SEC) return "";
  if (typeof lastReadSec === "number" && lastReadSec >= last) return "";
  const read = typeof lastReadSec === "number" && lastReadSec > 0 ? ` · last reading ${ageText(Math.max(0, Math.round(nowMs / 1000 - lastReadSec)))} ago` : "";
  return `<div class="swline sw-offline" data-testid="csm-switch-offline">offline: usage API unreachable (last try ${hhmm(last)})${esc(read)}</div>`;
}

function findAccount(panel: SwitchPanel, email: string): PanelAccount | undefined {
  return panel.accounts?.find((a) => a.email === email);
}

/** Priority rank of an email (accounts[].rank, else position in `priority`). */
function rankOf(panel: SwitchPanel, email: string | undefined): number | undefined {
  if (!email) return undefined;
  const r = findAccount(panel, email)?.rank;
  if (typeof r === "number") return r;
  const i = panel.priority?.indexOf(email) ?? -1;
  return i >= 0 ? i + 1 : undefined;
}

/** True when a panel exists and is fresh enough for claude-switch to own switching. */
export function panelFresh(panel: SwitchPanel | null, nowMs: number): panel is SwitchPanel {
  return !!panel && panelAge(panel, nowMs) <= PANEL_STALE_SEC;
}

const ACTIVITY_KINDS = new Set(["switch", "restore", "needsLogin", "cleared", "error", "rollback", "paused", "resumed", "offline", "ratelimit"]);
const MUTED_KINDS = new Set(["offline", "ratelimit"]);

/** HTML for the claude-switch status lines at the top of the Usage Limits view (empty-state line when missing or stale).
 * lastReadSec: newest usage reading the extension holds (epoch seconds); a reading after the last network failure hides the offline line. */
export function renderSwitchBlock(panel: SwitchPanel | null, nowMs: number, lastReadSec?: number, quota: QuotaEngine | null = null): string {
  const age = panel ? panelAge(panel, nowMs) : null;
  if (!panel || age === null || age > PANEL_STALE_SEC) {
    const why = panel && age !== null ? `${ageText(age)} old` : "file missing";
    return `<div class="swblock" data-testid="csm-switch-block"><div class="swline sw-info">claude-switch: no data (${esc(why)})</div></div>`;
  }
  const rank = rankOf(panel, panel.active?.email);
  const parts = [`claude-switch`, panel.active?.email ?? "?", ...(rank !== undefined ? [`#${rank}`] : []), panel.paused ? "PAUSED" : "auto"];
  let h = `<div class="swblock" data-testid="csm-switch-block"><div class="swline">${esc(parts.join(" · "))}</div>`;
  h += offlineLine(panel, nowMs, lastReadSec);
  if (panel.nextHint) h += `<div class="swline sw-hint">next: ${esc(panel.nextHint)}</div>`;
  return h + quotaEngineLine(quota, nowMs) + "</div>";
}

/** The Activity tab: claude-switch's latest meaningful events, newest first; null while the panel is missing or stale. */
export function renderSwitchActivity(panel: SwitchPanel | null, nowMs: number): { count: number; html: string } | null {
  if (!panelFresh(panel, nowMs)) return null;
  const events = [...(panel.events ?? [])]
    .filter((e) => ACTIVITY_KINDS.has(e.kind))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_EVENTS);
  let h = `<div class="swevents" data-testid="csm-switch-activity">`;
  for (const e of events) {
    h += `<div class="swline ${cls(e.kind)}${MUTED_KINDS.has(e.kind) ? " sw-muted" : ""}"><span class="num">${hhmm(e.ts)}</span>  ${esc(e.text)}</div>`;
  }
  if (!events.length) h += `<div class="swline sw-muted">No claude-switch activity yet</div>`;
  return { count: events.length, html: h + "</div>" };
}

export interface CardHeader {
  rank?: number;
  name: string;
  chip: "active" | "ready" | "exhausted" | "login" | "excluded" | "blocked";
  resetMs?: number; // exhausted: when the exhausting gauge(s) reset
  exhausted?: boolean; // active login that is also exhausted (the chip stays "active")
  loginNeeded?: boolean; // active login that claude-switch flags as needing a login (the chip stays "active")
  excluded?: boolean; // set only for accounts claude-switch lists (they get the skip box): true = never switched to
  blocked?: string; // non-active account claude-switch blocks (chip "blocked"): the reason, e.g. "billing"
  mythos?: boolean; // the account's model list serves Mythos (only some organizations do)
  gauges?: HeaderGauge[];
}
export interface HeaderGauge { label: string; short: string; pct: number; hot: boolean }
interface HGauge { label: string; pct: number | null; resetMs: number | null }

/** Display names: email local part, plus the domain's first label when two local parts collide. */
export function displayNames(emails: string[]): string[] {
  const local = (e: string): string => e.split("@")[0] || e;
  const counts = new Map<string, number>();
  for (const e of emails) counts.set(local(e).toLowerCase(), (counts.get(local(e).toLowerCase()) ?? 0) + 1);
  return emails.map((e) => {
    const [l, d] = [local(e), e.split("@")[1]?.split(".")[0]];
    return (counts.get(l.toLowerCase()) ?? 0) > 1 && d ? `${l}@${d}` : l;
  });
}

/** Header names of the Codex rows from their labels: "Codex", or "Codex ben" when the label names a login. */
export function codexNames(labels: string[]): string[] {
  const names = displayNames(labels.map((l) => l.replace(/^Codex · /, "")));
  return labels.map((l, i) => (l === "Codex" ? l : `Codex ${names[i]}`));
}

/** The single most-used gauge (null when none has a percentage). */
export function worstGauge(gauges: HGauge[]): { label: string; pct: number } | undefined {
  let w: HGauge | undefined;
  for (const g of gauges) if (typeof g.pct === "number" && (!w || g.pct > (w.pct as number))) w = g;
  return w ? { label: w.label.replace(/\s*\((5h|7d)\)/, ""), pct: w.pct as number } : undefined;
}

/**
 * All gauges with a percentage for the header line: session, weekly (all models), then scoped weeklies in arrival order.
 * A full all-models weekly drops the session: that session cannot be used, so the row hides it and the pool row skips it.
 */
export function headerGauges(gauges: HGauge[]): HeaderGauge[] {
  const rank = (l: string): number => (/^Session/i.test(l) ? 0 : /^Weekly(?!\s*·)/i.test(l) ? 1 : 2);
  const weeklyFull = gauges.some((g) => rank(g.label) === 1 && typeof g.pct === "number" && g.pct >= 100);
  const named = (g: HGauge): HeaderGauge => {
    const scoped = g.label.match(/^Weekly\s*·\s*(.+)$/i);
    const label = scoped ? scoped[1].trim() : g.label.replace(/\s*\((5h|7d)\)/, "");
    const pct = g.pct as number;
    return { label, short: label.charAt(0).toUpperCase(), pct, hot: pct >= 90 };
  };
  return gauges
    .filter((g) => typeof g.pct === "number" && !(weeklyFull && rank(g.label) === 0))
    .map((g, i) => ({ g, i, r: rank(g.label) }))
    .sort((x, y) => x.r - y.r || x.i - y.i)
    .map((x) => named(x.g));
}

/**
 * Header chip: the active login is always "active" (adding login needed and an exhausted reset); others
 * excluded > blocked > login needed > exhausted (a gauge at 100%) > ready. `excluded` (claude-switch lists the
 * account) is passed through: it ticks the skip box, and an active excluded login stays "active".
 */
export function headerChip(
  a: { active: boolean; loginNeeded: boolean; gauges: HGauge[]; excluded?: boolean; blocked?: string },
): Pick<CardHeader, "chip" | "resetMs" | "exhausted" | "loginNeeded" | "excluded" | "blocked"> {
  const full = a.gauges.filter((g) => typeof g.pct === "number" && g.pct >= 100);
  const resets = full.map((g) => g.resetMs).filter((r): r is number => typeof r === "number");
  const reset = resets.length ? { resetMs: Math.max(...resets) } : {};
  const ex = a.excluded === undefined ? {} : { excluded: a.excluded };
  if (a.active) return { chip: "active", ...(a.loginNeeded ? { loginNeeded: true } : {}), ...(full.length ? { exhausted: true, ...reset } : {}), ...ex };
  if (a.excluded) return { chip: "excluded", ...ex };
  if (a.blocked) return { chip: "blocked", blocked: a.blocked, ...ex };
  if (a.loginNeeded) return { chip: "login", ...ex };
  if (full.length) return { chip: "exhausted", ...reset, ...ex };
  return { chip: "ready", ...ex };
}

/** The table's "all accounts" row: logins able to take work now, their summed plan price, and per column the share of the pool used. */
export interface PoolSummary { ready: number; total: number; price: number; weighted: boolean; gauges: HeaderGauge[] }

/**
 * Pools the Claude rows (Codex and skipped logins stay out; undefined below two logins). Ready = a "ready" chip or an
 * active login that is neither exhausted nor waiting on a login. A column averages the logins that report that gauge,
 * each weighted by its plan price ($200 weighs 8x a $25 seat), or equally when any price is unknown.
 */
export function poolSummary<C extends { provider: string; plan?: string | null; hdr?: CardHeader }>(
  cards: C[],
  price: (plan: string | null | undefined) => number | null,
): PoolSummary | undefined {
  const pool = cards.filter((c): c is C & { hdr: CardHeader } => c.provider === "claude" && !!c.hdr && !c.hdr.excluded);
  if (pool.length < 2) return undefined;
  const prices = pool.map((c) => price(c.plan));
  const weighted = prices.every((p): p is number => typeof p === "number" && p > 0);
  const weight = (i: number): number => (weighted ? (prices[i] as number) : 1);
  const ready = pool.filter(({ hdr: h }) => h.chip === "ready" || (h.chip === "active" && !h.exhausted && !h.loginNeeded)).length;
  const labels: string[] = [];
  for (const c of pool) for (const g of c.hdr.gauges ?? []) if (!labels.includes(g.label)) labels.push(g.label);
  const gauges = labels.map((label): HeaderGauge => {
    let used = 0, cap = 0;
    pool.forEach((c, i) => {
      const g = (c.hdr.gauges ?? []).find((x) => x.label === label);
      if (g) { used += g.pct * weight(i); cap += weight(i); }
    });
    const pct = Math.round((used / cap) * 10) / 10;
    return { label, short: label.charAt(0).toUpperCase(), pct, hot: pct >= 90 };
  });
  return { ready, total: pool.length, price: weighted ? prices.reduce((s: number, p) => s + (p as number), 0) : 0, weighted, gauges };
}

/** claude-switch's skip flag for an account its panel lists (absent on older CLIs = false); undefined when it does not list the email. */
export function excludedOf(panel: SwitchPanel | null, email: string): boolean | undefined {
  const a = panel ? findAccount(panel, email) : undefined;
  return a ? a.excluded === true : undefined;
}

/** True/false by the account's last /v1/models read of that line ("mythos"), undefined when unlisted or never read. */
export function servesLine(panel: SwitchPanel | null, email: string, line: string): boolean | undefined {
  const a = panel ? findAccount(panel, email) : undefined;
  return a && Array.isArray(a.lines) ? a.lines.includes(line) : undefined;
}

/**
 * Login flag and block reason for a card. claude-switch's panel is the truth for the accounts it lists (its vault holds
 * the login it switches to); the extension's own registry flag only counts for accounts the panel does not list.
 */
export function loginState(panel: SwitchPanel | null, email: string, registryLoginNeeded: boolean): { loginNeeded: boolean; blocked?: string } {
  const a = panel ? findAccount(panel, email) : undefined;
  if (!a) return { loginNeeded: registryLoginNeeded };
  return { loginNeeded: a.needsLogin === true, ...(a.blocked ? { blocked: a.blocked } : {}) };
}

/** Emails a "Use this account" button may target: every account the panel lists except the excluded ones. */
export function useTargets(panel: SwitchPanel | null): string[] {
  return (panel?.accounts ?? []).filter((a) => a.excluded !== true).map((a) => a.email);
}

/** Lower-cased emails the panel marks excluded: the extension's own automatic picks (best, Rotate, auto-rotate) skip them. */
export function excludedEmails(panel: SwitchPanel | null): Set<string> {
  return new Set((panel?.accounts ?? []).filter((a) => a.excluded === true).map((a) => a.email.toLowerCase()));
}

/**
 * The table's rows by the room their login has left, most first. What the row shows decides: its fullest gauge. A login
 * without figures comes after those with room, then the full ones, the soonest reset first, then those that need a login
 * or are blocked. Equal ones: the dearer plan, then claude-switch's rank. Codex comes after Claude, ordered the same way,
 * and the Claude logins claude-switch skips are last. Stable.
 */
export function orderCards<C extends { provider: string; plan?: string | null; hdr: CardHeader }>(
  cards: C[],
  price: (plan: string | null | undefined) => number | null,
): C[] {
  const key = ({ provider, plan, hdr: h }: C): number[] => {
    const used = (h.gauges ?? []).map((g) => g.pct);
    const full = h.chip === "exhausted" || h.exhausted;
    const shut = h.chip === "login" || h.chip === "blocked" || h.loginNeeded;
    return [
      provider !== "claude" ? 1 : h.excluded ? 2 : 0,
      shut ? 3 : full ? 2 : used.length ? 0 : 1,
      full ? h.resetMs ?? Infinity : Math.max(0, ...used),
      -(price(plan) ?? 0),
      h.rank ?? Infinity,
    ];
  };
  return cards
    .map((c) => ({ c, k: key(c) }))
    .sort((x, y) => {
      const i = x.k.findIndex((v, n) => v !== y.k[n]);
      return i < 0 ? 0 : x.k[i] - y.k[i];
    })
    .map((x) => x.c);
}

/** Add every panel account (uuid + email) missing from the registry; no tokens, active login untouched. */
export function mergePanelAccounts(f: AccountsFile, panel: SwitchPanel | null): AccountsFile {
  const add: AccountInfo[] = [];
  for (const a of panel?.accounts ?? []) {
    if (!a.uuid || !/^[0-9a-f-]{36}$/.test(a.uuid) || !a.email) continue;
    if (f.accounts.some((x) => x.id === a.uuid) || add.some((x) => x.id === a.uuid)) continue;
    add.push({ id: a.uuid, email: a.email, lastSeenTs: 0 });
  }
  return add.length ? { ...f, accounts: [...f.accounts, ...add] } : f;
}

/** Per-account decorations for the existing cards (empty when nothing to say). */
export function accountBadges(panel: SwitchPanel | null, email: string): { rank?: number; loginNeeded?: string } {
  if (!panel) return {};
  const out: { rank?: number; loginNeeded?: string } = {};
  const rank = rankOf(panel, email);
  if (rank !== undefined) out.rank = rank;
  const a = findAccount(panel, email);
  if (a?.needsLogin) out.loginNeeded = a.needsLoginReason ?? "unknown";
  return out;
}

/** Badges keyed by email for every account the panel knows. */
export function allBadges(panel: SwitchPanel | null): Record<string, { rank?: number; loginNeeded?: string }> {
  const emails = new Set<string>([...(panel?.priority ?? []), ...(panel?.accounts ?? []).map((a) => a.email)]);
  const out: Record<string, { rank?: number; loginNeeded?: string }> = {};
  for (const e of emails) out[e] = accountBadges(panel, e);
  return out;
}
