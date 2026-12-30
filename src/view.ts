/**
 * view.ts — pure (vscode-free) presentation helpers shared by the extension UI.
 * Kept separate from runtime.ts so the grouping / formatting / matching logic
 * is unit-testable without a VS Code host.
 */
import type { SessionView, ModelStat } from "./core";
import { isBackground } from "./closingBuckets";

export type GroupKey = "limited" | "waiting" | "done" | "background" | "working" | "ended" | "unknown";

export interface GroupMeta {
  key: GroupKey;
  label: string;
  icon: string; // codicon id
  color: string; // ThemeColor id
}

export const GROUPS: GroupMeta[] = [
  { key: "limited", label: "Limited", icon: "error", color: "charts.red" },
  { key: "waiting", label: "Waiting for you", icon: "bell-dot", color: "charts.yellow" },
  { key: "done", label: "Your turn", icon: "comment", color: "charts.blue" },
  { key: "background", label: "In background", icon: "watch", color: "charts.purple" },
  { key: "working", label: "Working", icon: "sync", color: "charts.green" },
  { key: "ended", label: "Ended", icon: "circle-slash", color: "disabledForeground" },
  { key: "unknown", label: "Unknown", icon: "question", color: "disabledForeground" },
];

export const NEEDS_YOU: GroupKey[] = ["limited", "waiting", "done"];

export function groupOf(v: SessionView): GroupKey {
  if (v.bucket === "limited") return "limited";
  if (v.bucket === "working") return "working";
  if (v.bucket === "ended") return "ended";
  if (v.bucket === "attention") return v.sub === "waiting for you" ? "waiting" : isBackground(v) ? "background" : "done";
  return "unknown";
}

/** Utilization may arrive as a fraction (0-1) or a percent (0-100). Normalize to percent. */
export function normPct(u: unknown): number | null {
  if (typeof u !== "number" || !Number.isFinite(u)) return null;
  return u <= 1 ? u * 100 : u;
}

/** A reset timestamp may be epoch seconds, epoch ms, or an ISO string. Normalize to ms. */
export function normResetMs(r: unknown): number | null {
  if (typeof r === "number" && Number.isFinite(r)) return r < 1e12 ? r * 1000 : r;
  if (typeof r === "string") {
    const ms = Date.parse(r);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function fmtMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)}GB` : `${mb}MB`;
}

/**
 * Sub-status labels that merely restate the group header (and the row icon), so
 * printing them on the row wastes width. Dropped from the row description; the
 * exceptional subs ("working (stalled?)", "session limit", "API error", ...)
 * still show because they carry information the group header does not.
 */
const REDUNDANT_SUBS = new Set(["working", "your turn", "waiting for you", "ended", "unknown"]);

export function isRedundantSub(sub: string): boolean {
  return REDUNDANT_SUBS.has(sub.trim().toLowerCase());
}

/** Clamp an already-percent-scale value to [0, 100]. */
export function clampPct(u: unknown): number | null {
  if (typeof u !== "number" || !Number.isFinite(u)) return null;
  return Math.max(0, Math.min(100, u));
}

export interface OfficialGauge {
  key: string;
  label: string;
  pct: number;
  resetMs: number | null;
}

/**
 * Parse the api.anthropic.com/api/oauth/usage payload into gauges.
 *
 * Prefers the modern `limits[]` array (kind/group/percent/resets_at/scope) —
 * this is where per-model scoped limits such as "Weekly · Fable" appear — and
 * falls back to the legacy five_hour / seven_day / seven_day_* objects.
 * All values are percent-scale (4.0 = 4%), never fractions.
 */
export function parseOfficialGauges(p: unknown): OfficialGauge[] {
  const gauges: OfficialGauge[] = [];
  const seen = new Set<string>();
  const push = (key: string, label: string, pct: number | null, resetMs: number | null): void => {
    if (pct == null || seen.has(key)) return;
    seen.add(key);
    gauges.push({ key, label, pct, resetMs });
  };
  const root = (p ?? {}) as Record<string, unknown>;

  const limits = root.limits;
  if (Array.isArray(limits)) {
    for (const raw of limits) {
      if (!raw || typeof raw !== "object") continue;
      const l = raw as Record<string, unknown>;
      const pct = clampPct(typeof l.percent === "number" ? l.percent : (l.utilization as number));
      const resetMs = normResetMs(l.resets_at);
      const kind = typeof l.kind === "string" ? l.kind : "";
      const scope = l.scope as { model?: { display_name?: string }; surface?: string } | null | undefined;
      const scopeName = scope?.model?.display_name || scope?.surface || "";
      if (kind === "session") push("session", "Session (5h)", pct, resetMs);
      else if (kind === "weekly_all") push("weekly", "Weekly (7d)", pct, resetMs);
      else if (scopeName) push(`weekly-${scopeName.toLowerCase()}`, `Weekly · ${scopeName}`, pct, resetMs);
      else if (kind) push(kind, kind.replace(/_/g, " "), pct, resetMs);
    }
  }

  // Legacy objects: only fill gaps the limits[] array did not cover.
  const legacy = (field: string, key: string, label: string): void => {
    const o = root[field] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    if (o && o.utilization != null) push(key, label, clampPct(o.utilization as number), normResetMs(o.resets_at));
  };
  legacy("five_hour", "session", "Session (5h)");
  legacy("seven_day", "weekly", "Weekly (7d)");
  legacy("seven_day_opus", "weekly-opus", "Weekly · Opus");
  legacy("seven_day_sonnet", "weekly-sonnet", "Weekly · Sonnet");
  return gauges;
}

// ---------------------------------------------------------------------------
// Multi-account presentation helpers
// ---------------------------------------------------------------------------

/** One account entry as shown in the webview's switcher row. */
export interface AccountView {
  id: string;
  email: string;
  label: string;
  active: boolean; // currently the Claude Code login on this machine
  selected: boolean; // currently displayed in the panel
  ts: number | null; // epoch sec of its last successful usage fetch
  stale: boolean; // stored token expired/rejected — data is last-known only
  needsLogin?: boolean; // stored refresh token revoked — only a new Claude Code login brings it back
  excluded?: boolean; // claude-switch's skip box is ticked: the extension's automatic picks skip it
  gauges: { key: string; label: string; pct: number | null; resetMs: number | null }[]; // last-known official gauges ([] = none yet)
  plan: string | null; // "$200 Max" etc: planLabels setting, else derived from the login's rate-limit tier
}

/**
 * Human plan label from the Claude Code keychain payload (`rateLimitTier`, e.g.
 * "default_claude_max_20x", falling back to `subscriptionType`) or a Team seat
 * tier ("team_tier_1" premium, "team_standard"). Prices are the public monthly
 * list prices (Team seats billed monthly); unknown tiers surface as-is rather than guessed.
 */
export function claudePlanLabel(tier: string | null | undefined, subscription?: string | null): string | null {
  const t = (tier ?? "").toLowerCase();
  if (t === "team_tier_1") return "$125 Team Premium";
  if (t === "team_standard") return "$25 Team Standard";
  if (t === "team" || t.startsWith("team_")) return "Team";
  if (t === "enterprise") return "Enterprise";
  if (t.includes("max_20x")) return "$200 Max";
  if (t.includes("max_5x")) return "$100 Max";
  if (t.includes("max")) return "Max";
  if (t.includes("pro")) return "$20 Pro";
  const s = (subscription ?? "").toLowerCase();
  if (s === "max") return "Max";
  if (s === "pro") return "$20 Pro";
  if (s) return s.charAt(0).toUpperCase() + s.slice(1);
  return null;
}

/** Monthly price in a plan label ("$200 Max" -> 200), null when it names none. */
export function planPrice(label: string | null | undefined): number | null {
  const m = /\$\s*(\d+(?:\.\d+)?)/.exec(label ?? "");
  return m ? Number(m[1]) : null;
}

/**
 * The plan-identifying tier from the keychain payload. Team and Enterprise seats
 * carry a Max-style `rateLimitTier` (e.g. "default_claude_max_5x"), so for them
 * the seat tier (`oauthAccount.seatTier`, e.g. "team_tier_1") names the plan when
 * known, else `subscriptionType`; otherwise `rateLimitTier`, falling back to
 * `subscriptionType`.
 */
export function claudePlanTier(rateLimitTier: unknown, subscriptionType: unknown, seatTier?: unknown): string | undefined {
  const sub = typeof subscriptionType === "string" ? subscriptionType : "";
  if (/^team$/i.test(sub) && typeof seatTier === "string" && /^team_[a-z0-9_]+$/i.test(seatTier)) return seatTier.toLowerCase();
  if (/^(team|enterprise)$/i.test(sub)) return sub;
  if (typeof rateLimitTier === "string" && rateLimitTier) return rateLimitTier;
  return sub || undefined;
}

/** Human plan label from Codex's `planType` ("plus", "pro", "prolite", ...). */
export function codexPlanLabel(plan: string | null | undefined): string | null {
  const p = (plan ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!p) return null;
  if (p === "prolite") return "$100 Pro Lite";
  if (p === "selfservebusinessprolite") return "Business Premium"; // a Standard seat reports "team"
  if (p === "pro") return "$200 Pro";
  if (p === "plus") return "$20 Plus";
  if (p === "free") return "Free";
  return p.charAt(0).toUpperCase() + p.slice(1);
}

/**
 * Short pill labels for a set of account emails: the local part alone when it
 * is unambiguous ("bilal"), local@domain-word when two accounts share a local
 * part ("info@glossgo" vs "info@softween").
 */
export function accountPillLabels(emails: string[]): string[] {
  const locals = emails.map((e) => {
    const at = e.indexOf("@");
    return at > 0 ? e.slice(0, at) : e;
  });
  return locals.map((local, i) => {
    const dup = locals.some((other, j) => j !== i && other.toLowerCase() === local.toLowerCase());
    if (!dup) return local;
    const domain = emails[i].slice(emails[i].indexOf("@") + 1);
    const word = domain.split(".")[0] || domain;
    return word ? `${local}@${word}` : local;
  });
}

/**
 * History points belonging to one account: points tagged with its id, plus —
 * only for the account that is the CURRENT active login — untagged legacy
 * points (pre-multi-account extension writes and terminal-statusline writes,
 * which always describe the active login).
 */
export function filterHistoryForAccount<T extends { acct?: string }>(
  points: T[],
  accountId: string | null,
  isActiveLogin: boolean,
): T[] {
  if (!accountId) return points;
  return points.filter((p) => (p.acct ? p.acct === accountId : isActiveLogin));
}

/** One session row in the webview's "Sessions (5h tokens)" breakdown. */
export interface SessionTokenRow {
  label: string;
  tokens: number;
  pct: number; // share of the machine's 5h total, 0-100
}

/**
 * Top sessions by 5h token spend, labeled with live session titles where the
 * session is still visible (fallback: the short session id).
 */
export function topSessionRows(
  bySession5h: Record<string, number>,
  titles: Map<string, string>,
  fiveHourTotal: number,
  n = 6,
): SessionTokenRow[] {
  const summed = Object.values(bySession5h).reduce((s, v) => s + v, 0);
  const total = Math.max(fiveHourTotal, summed, 1);
  return Object.entries(bySession5h)
    .filter(([, tokens]) => tokens > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([sid, tokens]) => ({
      label: titles.get(sid) ?? `session ${sid.slice(0, 8)}`,
      tokens,
      pct: Math.min(100, Math.round((tokens / total) * 100)),
    }));
}

/**
 * Collapse whitespace runs (VS Code tab labels can carry literal newlines,
 * e.g. an icon glyph stacked over the title text), strip a trailing
 * ellipsis/dots, trim, and lowercase — for tolerant tab-label matching.
 */
export function normLabel(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/[….]+$/, "")
    .trim()
    .toLowerCase();
}

export function labelsMatch(tabLabel: string, title: string): boolean {
  const a = normLabel(tabLabel);
  const b = normLabel(title);
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/** Longest session title the Claude Code extension shows untruncated in its tab. */
export const TAB_TITLE_MAX = 25;

/**
 * The tab label the Claude Code extension gives a session title: a title over
 * 25 characters (UTF-16 units) becomes its first 24 + "…", trailing spaces kept,
 * nothing trimmed or collapsed (anthropic.claude-code 2.1.311 `VO1`; matches 29
 * of 30 real tab labels, the 30th has no ai-title).
 */
export function truncatedLabel(title: string): string {
  return title.length > TAB_TITLE_MAX ? title.substring(0, TAB_TITLE_MAX - 1) + "…" : title;
}

/**
 * Label match for the remote paths (terminal write, keystrokes), after
 * collapsing whitespace, trimming and lowercasing both sides:
 *  - equal labels of 8+ characters match ("yap", "zsh" never do);
 *  - a label ending in "…" matches a title that truncates to exactly that label
 *    (truncatedLabel), so its stem (8+ characters) must be followed by more of
 *    the title: a shorter title equal to the stem, or one Claude Code would show
 *    in full, never matches;
 *  - a label ending in "..." matches a longer title that starts with its stem
 *    (8+ characters).
 * The panel UI keeps the tolerant labelsMatch.
 */
export function labelsMatchStrict(label: string, title: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const a = norm(label);
  const b = norm(title);
  if (!a || !b) return false;
  if (a === b) return a.length >= 8;
  if (a.endsWith("…")) return a.length > 8 && norm(truncatedLabel(title)) === a;
  if (a.endsWith("...")) {
    const stem = a.slice(0, -3);
    return stem.length >= 8 && b !== stem && b.startsWith(stem);
  }
  return false;
}

/**
 * Session rows ordered by token spend (descending); ties fall back to the most
 * recent activity. Stable, so group membership (which is decided per row) is
 * unaffected — only the order inside each group changes.
 */
export function sortByTokens<T extends { lastActivityMs: number }>(views: ReadonlyArray<T>, tokOf: (v: T) => number): T[] {
  return [...views].sort((a, b) => tokOf(b) - tokOf(a) || b.lastActivityMs - a.lastActivityMs);
}

export function fmtTokensCompact(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}K`;
  return `${(n / 1e6).toFixed(2)}M`;
}

// ---------------------------------------------------------------------------
// Burn-rate ETA: from the 1/min usage history, how fast is the 5h window
// filling and will it hit 100% before its own reset?
// ---------------------------------------------------------------------------

export interface BurnEta {
  perHour: number; // percent points per hour
  fullAtMs: number; // projected epoch ms of hitting 100%
  beforeReset: boolean; // true = fills up BEFORE the window resets
}

export function computeBurnEta(
  history: { t: number; fh: number | null }[],
  currentPct: number | null,
  resetMs: number | null,
  nowMs: number,
  windowMs = 45 * 60_000,
): BurnEta | null {
  if (currentPct == null || currentPct >= 100) return null;
  const pts = history.filter((p) => p.fh != null && p.t > 0 && nowMs - p.t <= windowMs && p.t <= nowMs);
  if (pts.length < 3) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  const dtH = (last.t - first.t) / 3600e3;
  if (dtH < 10 / 60) return null; // need >= 10 min of signal
  // A reset inside the window (a big drop) makes the slope meaningless.
  for (let i = 1; i < pts.length; i++) {
    if ((pts[i].fh as number) < (pts[i - 1].fh as number) - 5) return null;
  }
  const perHour = ((last.fh as number) - (first.fh as number)) / dtH;
  if (perHour <= 0.5) return null; // flat or falling -> no meaningful ETA
  const fullAtMs = nowMs + ((100 - currentPct) / perHour) * 3600e3;
  return { perHour, fullAtMs, beforeReset: resetMs != null && fullAtMs < resetMs };
}

// ---------------------------------------------------------------------------
// Rough cost estimate per model. Prices are USD per MTok (input/output);
// cache-write is billed at 1.25x input. Models without public pricing
// (e.g. Fable/Mythos) return null and are labeled "not priced" in the UI.
// ---------------------------------------------------------------------------

function priceFor(modelId: string): { inUsd: number; outUsd: number } | null {
  const s = modelId.toLowerCase();
  if (s.includes("opus")) return { inUsd: 15, outUsd: 75 };
  if (s.includes("sonnet")) return { inUsd: 3, outUsd: 15 };
  if (s.includes("haiku")) return { inUsd: 1, outUsd: 5 };
  return null;
}

export function estimateCostUsd(m: ModelStat, modelId: string): number | null {
  const p = priceFor(modelId);
  if (!p) return null;
  const crTok = m.crTok ?? 0; // old persisted ModelStat objects predate this field
  return (m.inTok * p.inUsd + m.outTok * p.outUsd + m.cwTok * p.inUsd * 1.25 + crTok * p.inUsd * 0.1) / 1e6;
}

/** Compact reasoning-effort label, e.g. "medium" -> "med". Passes unknowns through. */
export function shortEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  const s = effort.trim().toLowerCase();
  if (!s) return undefined;
  const map: Record<string, string> = {
    minimal: "min",
    low: "low",
    medium: "med",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  };
  return map[s] ?? s;
}

/**
 * "claude-fable-5" -> "Fable 5", "claude-opus-4-8" -> "Opus 4.8",
 * "claude-haiku-4-5-20251001" -> "Haiku 4.5". The leading word is the family;
 * trailing numeric segments are the version and get joined with dots so
 * "opus-4-8" reads as a version ("4.8"), not two separate numbers.
 */
export function shortModelName(id: string): string {
  const base = id
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "")
    .trim();
  if (!base) return id;
  const parts = base.split("-");
  const family = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  const rest = parts.slice(1);
  if (rest.length === 0) return family;
  const sep = rest.every((p) => /^\d+$/.test(p)) ? "." : " ";
  return `${family} ${rest.join(sep)}`;
}

export interface PsRow {
  pid: number;
  ppid?: number; // present only when the 4-column form was parsed
  cpu: number;
  rssMb: number;
  name?: string; // of the program, when the listing has it as a fifth column
}

/**
 * Parse `ps` process-listing output into rows (rss kB -> MB), skipping junk
 * lines. Supports both the legacy 3-column form (`ps -o pid=,pcpu=,rss=`,
 * scoped to a `-p` pid list — no `ppid`) and the 4-column form
 * (`ps -axo pid=,ppid=,pcpu=,rss=`, a system-wide snapshot used by
 * `subtreeTotals` to sum a session's full process subtree).
 */
export function parsePsOutput(stdout: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of stdout.split("\n")) {
    const p = line.trim().split(/\s+/);
    if (p.length < 3) continue;
    const pid = parseInt(p[0], 10);
    if (!Number.isFinite(pid)) continue;
    if (p.length >= 4) {
      const ppid = parseInt(p[1], 10);
      const cpu = parseFloat(p[2]);
      const rssKb = parseInt(p[3], 10);
      rows.push({
        pid,
        ppid: Number.isFinite(ppid) ? ppid : undefined,
        cpu: Number.isFinite(cpu) ? cpu : 0,
        rssMb: Math.round((Number.isFinite(rssKb) ? rssKb : 0) / 1024),
        ...(p.length > 4 ? { name: p.slice(4).join(" ") } : {}),
      });
      continue;
    }
    const cpu = parseFloat(p[1]);
    const rssKb = parseInt(p[2], 10);
    rows.push({
      pid,
      cpu: Number.isFinite(cpu) ? cpu : 0,
      rssMb: Math.round((Number.isFinite(rssKb) ? rssKb : 0) / 1024),
    });
  }
  return rows;
}

/**
 * Sum cpu% + rssMb across a root pid and every descendant (BFS over the
 * ppid links from a 4-column `parsePsOutput` snapshot). A session's real
 * footprint is not just its top-level pid: Claude Code spawns ~14 MCP-server
 * children plus tool subprocesses under it, all invisible to a single-pid
 * `ps -p` sample. Cycle-safe (a pid is only summed once) and tolerant of a
 * root that no longer exists in `rows` (process exited between sample ticks).
 */
export function subtreeTotals(rows: PsRow[], rootPid: number): { cpu: number; rssMb: number } {
  const byPid = new Map<number, PsRow>();
  const childrenOf = new Map<number, number[]>();
  for (const r of rows) {
    byPid.set(r.pid, r); // ps rarely repeats a pid; last one wins if it does
    if (r.ppid == null) continue;
    const kids = childrenOf.get(r.ppid);
    if (kids) kids.push(r.pid);
    else childrenOf.set(r.ppid, [r.pid]);
  }

  let cpu = 0;
  let rssMb = 0;
  const seen = new Set<number>();
  const queue: number[] = [rootPid];
  while (queue.length) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (row) {
      cpu += row.cpu;
      rssMb += row.rssMb;
    }
    for (const child of childrenOf.get(pid) ?? []) if (!seen.has(child)) queue.push(child);
  }
  return { cpu, rssMb };
}

/** Text of a session or another Mac for a VS Code message, which would draw `[label](command:...)` as a link that runs the command. */
export function plainText(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\]\(/g, "] (");
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
