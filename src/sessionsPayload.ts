/**
 * sessionsPayload.ts - what the Sessions view is sent: the rows by state, the filter strips and the totals.
 *
 * The session list is a real data grid instead of a TreeView: TreeItems can
 * only render one free-flowing description string, so every value change made
 * the row reflow. Here each column is a fixed grid track, all numerics render
 * in the editor's monospace with tabular figures, and the fastest-changing
 * columns sit on the right, so values update strictly in place. No vscode import.
 */
import { backgroundByDue, fmtClock, timingNote, watchedLate, type WatchEntry } from "./closingBuckets";
import { formatReset, type TokenUsage } from "./core";
import { tabOwner } from "./projects";
import type { ProviderCounts } from "./providers/registry";
import { computerOf, providerLabel, type AgentProvider, type ClosingKind, type ProviderHealth, type SessionView } from "./providers/types";
import { displayNames } from "./switchPanel";
import { GROUPS, fmtTokensCompact, groupOf, isRedundantSub, shortEffort, shortModelName, sortByTokens, type GroupKey } from "./view";

interface SessionRow {
  id: string; // opaque provider-qualified key
  provider: AgentProvider;
  providerLabel: string;
  title: string;
  who: string; // the start of the title that names the session: "WEBSHOP s2" ("" when it has no such tab name)
  machine: string; // the computer it runs on ("" while only one is known)
  tabOn: string; // the computer whose window has its tab ("" when that is the one it runs on)
  worksOn: string; // the other computers a command of it works on right now ("" when none)
  account: string; // short name of the account it runs on ("" when unknown, or while only one is known)
  sub: string; // extra status ("" when it just restates the group)
  reset: string; // formatted limit reset ("" when none)
  tokens: string; // compact 5h tokens ("" below the 10k floor)
  share: number; // 0-100 share of this machine's 5h token total
  hog: boolean; // top 5h token consumer
  model: string;
  effort: string; // reasoning effort ("" when unknown)
  lastMs: number; // last activity epoch ms — age ticks client-side
  dir: string;
  project: string; // project tag ("" when no project rules are set or none matched)
  projectIdx: number; // the tag's color slot (-1: none)
  cpu: number | null;
  rssMb: number | null;
  cpuHog: boolean;
  stale: boolean; // "working" but silent — warning tint on the state dot
  closing: "" | ClosingKind; // "your turn" closing status line, replaces the dot ("" when none)
  closingText: string; // text after the closing emoji ("" when none)
  due: string; // ⏳ finish clock, e.g. "06:15" ("" when none)
  late: string; // ⏳ past its finish time: the warning ("" when on time)
  watch: string; // continuity watch label of a late ⏳ row: "watched · next HH:MM" (quiet, late is "") or "gave up" (with late); "" when none
  ended: boolean;
  canTranscript: boolean;
  canKill: boolean;
  canResume: boolean;
  closeOn: string; // the other computer its close button ends it on ("" without that button)
  tip: string; // full tooltip (title, status, model, cwd, id, ...)
}

export interface SessionsPayload {
  type: "update";
  groups: { key: GroupKey; label: string; count: number; rows: SessionRow[] }[];
  totalCpu: number | null;
  totalRss: number | null;
  effort: string; // "" when unknown
  filter: string; // active list filter label, "" when none
  providerCounts: ProviderCounts;
  providerFilter: AgentProvider | "all";
  projects: ProjectStrip | null; // null when no project rules are set
  machines: MachineStrip | null; // null while only one computer is known
  machineNote: string; // why another Mac's sessions are missing ("" when they are not)
  accounts: boolean; // two or more accounts are known: every row names its own
  health: ProviderHealth[];
  emptyMessage: string;
}

/** The computer filter strip: this Mac first, sessions per computer, the active filter. */
export interface MachineStrip {
  names: string[];
  counts: Record<string, number>;
  filter: string; // "all" or one of the names
}

/** The project filter strip: rule names in order (then the projects only tab names give), sessions per project (and "other"), the active filter. */
export interface ProjectStrip {
  names: string[];
  counts: Record<string, number>;
  filter: string; // "all", a rule name or "other"
}

export function buildSessionsPayload(
  views: SessionView[],
  resources: (v: SessionView) => { cpu: number; rssMb: number } | undefined, // the session's processes, sampled lately
  tokens: TokenUsage | null,
  hogId: string | null,
  filter: string,
  cpuHogThreshold: number,
  providerCounts: ProviderCounts,
  providerFilter: AgentProvider | "all",
  health: ProviderHealth[],
  machineNote: string,
  accountEmails: readonly string[],
  emptyMessage: string,
  burnShare: ReadonlyMap<string, number> | null = null,
  projects: ProjectStrip | null = null,
  machines: MachineStrip | null = null,
  watch: ReadonlyMap<string, WatchEntry> | null = null,
  remoteTab = false, // remote-tab is installed: it can close a Claude session of another Mac
): SessionsPayload {
  const nowSec = Date.now() / 1000;
  const emails = [...new Set([...accountEmails, ...views.flatMap((v) => (v.account ? [v.account] : []))])]; // the other Mac may know accounts this one does not
  const names = displayNames(emails); // as on the account cards
  const accountName = new Map(emails.length > 1 ? emails.map((e, i) => [e, names[i]] as const) : []);
  const grouped = new Map<GroupKey, SessionRow[]>();
  let totalCpu = 0;
  let totalRss = 0;
  let anyRes = false;
  const tokOf = (v: SessionView): number =>
    v.tokens ?? (v.provider === "claude" ? (tokens?.bySession5h?.[v.sessionId] ?? 0) : 0);
  // In background lists the soonest finish time first; the other groups keep the token order.
  for (const v of backgroundByDue(sortByTokens(views, tokOf))) {
    const g = groupOf(v);
    const res = resources(v);
    if (res) {
      totalCpu += res.cpu;
      totalRss += res.rssMb;
      anyRes = true;
    }
    const tok = tokOf(v);
    const tokenScope = v.tokenScope ?? (v.provider === "claude" ? "rolling-5h" : undefined);
    const total5h = tokens?.fiveHour ?? 0;
    // Once the burn tracker has data its share (priced, subagents included) replaces the raw token share.
    const burnPct = burnShare && v.provider === "claude" ? (burnShare.get(v.sessionId) ?? 0) : undefined;
    const share =
      burnPct !== undefined
        ? Math.round(burnPct)
        : tokenScope === "rolling-5h" && tok && total5h > 0
          ? Math.round((tok / total5h) * 100)
          : 0;
    const resTip = res ? `\nCPU: ${Math.round(res.cpu)}%  RAM: ${res.rssMb}MB  (pid ${v.pid})` : "";
    const tokTip =
      tok >= 10_000
        ? `\ntokens (${tokenScope === "thread-total" ? "thread total" : "rolling 5h"}): ${fmtTokensCompact(tok)}${share >= 1 ? ` · ${share}% of this Mac's ${burnPct !== undefined ? "5h limit burn" : "total"}` : ""}${v.provider === "claude" && v.sessionId === hogId ? " · top consumer" : ""}`
        : "";
    const row: SessionRow = {
      id: v.key,
      provider: v.provider,
      providerLabel: providerLabel(v.provider),
      title: v.title,
      who: tabOwner(v.title),
      machine: machines ? computerOf(v, machines.names[0]) : "",
      tabOn: v.tabOn ?? "",
      worksOn: (v.worksOn ?? []).join(", "),
      account: accountName.get(v.account ?? "") ?? "",
      sub: isRedundantSub(v.sub) ? "" : v.sub,
      reset: v.resetText ? formatReset(v.resetText, nowSec) : "",
      tokens: tok >= 10_000 ? fmtTokensCompact(tok) : "",
      share,
      hog: v.provider === "claude" && v.sessionId === hogId,
      model: v.model ? shortModelName(v.model) : "",
      effort: shortEffort(v.effort) ?? "",
      lastMs: v.lastActivityMs,
      dir: v.cwdLabel ?? "",
      project: projects && v.project ? v.project : "",
      projectIdx: projects && v.project ? projects.names.indexOf(v.project) : -1,
      cpu: res ? Math.round(res.cpu) : null,
      rssMb: res ? res.rssMb : null,
      cpuHog: !!res && res.cpu >= cpuHogThreshold,
      stale: g === "working" && v.stale,
      closing: (g === "done" || g === "background") && v.closing ? v.closing.kind : "",
      closingText: (g === "done" || g === "background") && v.closing ? v.closing.text : "",
      due: v.closingTiming?.dueMs != null ? fmtClock(v.closingTiming.dueMs) : "",
      ...watchedLate(v.closingTiming?.overdue ? timingNote(v.closingTiming) : "", v.provider === "claude" && v.closingTiming ? watch?.get(v.sessionId) : undefined),
      ended: g === "ended",
      canTranscript: v.capabilities.transcript,
      canKill: v.capabilities.kill,
      canResume: v.capabilities.resume,
      closeOn: remoteTab && v.provider === "claude" && g !== "ended" ? (v.machine ?? v.runsOn ?? "") : "",
      tip: v.tooltip + (v.account ? `\naccount: ${v.account}` : "") + resTip + tokTip,
    };
    const arr = grouped.get(g) ?? [];
    arr.push(row);
    grouped.set(g, arr);
  }
  const groups = GROUPS.filter((m) => grouped.get(m.key)?.length).map((m) => ({
    key: m.key,
    label: m.label,
    count: grouped.get(m.key)!.length,
    rows: grouped.get(m.key)!,
  }));
  // Effort also appears per row (user preference); the meta strip keeps the
  // value visible on narrow panels where the eff column is hidden. Effort is
  // per session, so the strip shows it only when every session agrees.
  const efforts = new Set(views.map((v) => v.effort).filter(Boolean));
  const effort = efforts.size === 1 ? (shortEffort([...efforts][0]) ?? "") : "";
  return {
    type: "update",
    groups,
    totalCpu: anyRes ? Math.round(totalCpu) : null,
    totalRss: anyRes ? totalRss : null,
    effort,
    filter,
    providerCounts,
    providerFilter,
    projects,
    machines,
    machineNote,
    accounts: accountName.size > 0,
    health,
    emptyMessage,
  };
}
