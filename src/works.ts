/**
 * works.ts - the Works tab of the Usage limits view: the plans live sessions
 * work on, how far each plan is, and how many sessions and agents are on it.
 *
 * A plan is a folder `docs/workspace/plans/<name>/` with an
 * `epics-and-stories.md` (the feature-plan format: `### E1.2 - Title`
 * headings, a `status:` line under each). Progress is stories with
 * `status: done` over the stories that count (dropped, superseded and
 * cancelled ones do not). A session works on the plan its tool calls named
 * most often (core.ts keeps those names as `planRefs`); a tool call naming more
 * than MAX_PLANS_PER_CALL plans is a survey and names none. Agents are a
 * session's unfinished subagents that wrote in the last AGENT_QUIET_MS.
 * The tab shows only when some workspace or session folder lies inside a tree
 * with a `docs/workspace/plans` folder. No vscode import.
 */
import * as fs from "fs";
import * as path from "path";

export const PLANS_SUBDIR = path.join("docs", "workspace", "plans");
const PLAN_FILE = "epics-and-stories.md";
const PLAN_REF = /docs\/workspace\/plans\/([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const PLAN_KEYS = ["file_path", "notebook_path", "path", "cwd", "command", "prompt", "pattern"];
const MAX_PLANS_PER_CALL = 3;
const STORY = /^### (E\d+(?:\.\d+)+)\s*[-–—:]\s*(.*?)\s*$/;
const META = /^([a-z][a-z-]*):\s*(.*?)\s*$/;
const DROPPED = new Set(["dropped", "superseded", "cancelled"]);
export const AGENT_QUIET_MS = 30 * 60_000;
const MAX_WALK_UP = 12;

/** The plan folder names a tool call's input names (paths, command, Agent prompt, search pattern); none for a survey. */
export function planNames(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of PLAN_KEYS) {
    const v = o[key];
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(PLAN_REF)) if (!out.includes(m[1])) out.push(m[1]);
  }
  return out.length > MAX_PLANS_PER_CALL ? [] : out;
}

/** The plan a session works on: the known name its tool calls named most often, a tie going to the most recent. */
export function planOf(refs: readonly string[] | undefined, known: (name: string) => boolean): string | undefined {
  if (!refs?.length) return undefined;
  const score = new Map<string, { n: number; last: number }>();
  refs.forEach((name, i) => {
    if (!known(name)) return;
    score.set(name, { n: (score.get(name)?.n ?? 0) + 1, last: i });
  });
  let best: string | undefined;
  let top = { n: 0, last: -1 };
  for (const [name, s] of score) {
    if (s.n > top.n || (s.n === top.n && s.last > top.last)) {
      best = name;
      top = s;
    }
  }
  return best;
}

export interface PlanCounts {
  title: string;
  done: number;
  total: number;
  next?: { id: string; title: string };
}

function frontmatterTitle(lines: readonly string[]): string | undefined {
  if (lines[0]?.trim() !== "---") return undefined;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") return undefined;
    const m = /^title:\s*(.*)$/.exec(line.trim());
    if (m) return m[1].split(" #")[0].trim() || undefined;
  }
  return undefined;
}

/** Title and story counts of a plan file (plan-sync's parse: metadata lines right under the heading, fenced code skipped). */
export function parsePlan(text: string, fallbackTitle: string): PlanCounts {
  const lines = text.split("\n");
  const stories: { id: string; title: string; status: string }[] = [];
  let fenced = false;
  let current: { id: string; title: string; status: string } | undefined;
  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      current = undefined;
      continue;
    }
    if (fenced) continue;
    const story = STORY.exec(line);
    if (story) {
      current = { id: story[1], title: story[2], status: "" };
      stories.push(current);
      continue;
    }
    const meta = current ? META.exec(line) : null;
    if (meta && current) {
      if (meta[1] === "status") current.status = meta[2].toLowerCase();
    } else if (line.trim()) current = undefined;
  }
  const counted = stories.filter((s) => !DROPPED.has(s.status));
  const open = counted.find((s) => s.status !== "done");
  return {
    title: frontmatterTitle(lines) ?? fallbackTitle,
    done: counted.filter((s) => s.status === "done").length,
    total: counted.length,
    ...(open ? { next: { id: open.id, title: open.title } } : {}),
  };
}

export interface WorkSessionInput {
  key: string;
  title: string;
  live: boolean;
  working: boolean;
  cwd?: string;
  transcriptPath?: string;
  planRefs?: readonly string[];
}

export interface WorkSession {
  key: string;
  title: string;
  working: boolean;
  agents: number;
  tip: string;
}

export interface WorkRow {
  id: string;
  title: string;
  pct: number; // stories done, 0-100
  count: string; // "19/22"
  progress: string; // "86% done · 14% left"
  meta: string; // "2 sessions · 1 working · 3 agents"
  next: string; // "next: E3.2 Paddle checkout", "" when every story is done
  tip: string;
  agents: number;
  sessions: WorkSession[];
}

export interface WorksPayload {
  on: boolean; // a plans folder was found: the tab shows
  headline: string;
  rows: WorkRow[];
  empty: string;
  note: string;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

interface Cached<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

/** Reads plans and subagent files with per-file caches; one instance per window. */
export class WorksReader {
  private readonly roots = new Map<string, string | null>(); // folder -> the plans folder above it, null when none
  private readonly plans = new Map<string, Cached<PlanCounts>>(); // plan file -> its counts
  private readonly finished = new Set<string>(); // subagent meta files marked finished (never reopen)

  /** The plans folder at or above `dir` (cached per folder). */
  rootOf(dir: string): string | undefined {
    const hit = this.roots.get(dir);
    if (hit !== undefined) return hit ?? undefined;
    let found: string | null = null;
    let cur = path.resolve(dir);
    for (let i = 0; i < MAX_WALK_UP; i++) {
      const candidate = path.join(cur, PLANS_SUBDIR);
      if (isDir(candidate)) {
        found = candidate;
        break;
      }
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    this.roots.set(dir, found);
    return found ?? undefined;
  }

  private planCounts(folder: string): PlanCounts | undefined {
    const file = path.join(folder, PLAN_FILE);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return isDir(folder) ? { title: path.basename(folder), done: 0, total: 0 } : undefined;
    }
    const hit = this.plans.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    const value = parsePlan(text, path.basename(folder));
    this.plans.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  }

  /** Unfinished subagents of a transcript (`<id>.jsonl` -> `<id>/subagents/`) whose log changed in the last AGENT_QUIET_MS. */
  runningAgents(transcriptPath: string | undefined, nowMs: number): number {
    if (!transcriptPath?.endsWith(".jsonl")) return 0;
    const dir = path.join(transcriptPath.slice(0, -".jsonl".length), "subagents");
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    let n = 0;
    for (const name of names) {
      if (!name.endsWith(".meta.json")) continue;
      const metaFile = path.join(dir, name);
      if (this.finished.has(metaFile)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as { finished?: unknown };
        if (meta.finished) {
          this.finished.add(metaFile);
          continue;
        }
        const log = metaFile.slice(0, -".meta.json".length) + ".jsonl";
        if (nowMs - fs.statSync(log).mtimeMs <= AGENT_QUIET_MS) n++;
      } catch {
        /* a meta file being written, or a log not there yet: not counted */
      }
    }
    return n;
  }

  /** The Works tab: one row per plan with a live session on it, the busiest first. */
  build(sessions: readonly WorkSessionInput[], folders: readonly string[], nowMs: number): WorksPayload {
    const dirs = [...folders, ...sessions.map((s) => s.cwd ?? "")].filter(Boolean);
    const roots = [...new Set(dirs.map((d) => this.rootOf(d)).filter((r): r is string => !!r))];
    const note =
      "Progress: stories marked status: done in each plan's epics-and-stories.md. A session joins the plan its tool calls named most often; agents are its unfinished subagents active in the last 30 min.";
    const empty = "No live session is working on a plan. A session joins a plan when its tool calls touch docs/workspace/plans/<plan>/.";
    if (!roots.length) return { on: false, headline: "", rows: [], empty, note };
    const folderOf = (name: string): string | undefined => roots.map((r) => path.join(r, name)).find(isDir);
    const groups = new Map<string, { folder: string; sessions: WorkSession[] }>();
    for (const s of sessions) {
      if (!s.live) continue;
      const name = planOf(s.planRefs, (n) => !!folderOf(n));
      const folder = name ? folderOf(name) : undefined;
      if (!name || !folder) continue;
      const agents = this.runningAgents(s.transcriptPath, nowMs);
      const tip = `${s.title}\n${s.working ? "working" : "not working right now"}${agents ? ` · ${plural(agents, "agent")}` : ""}`;
      const g = groups.get(name) ?? { folder, sessions: [] };
      g.sessions.push({ key: s.key, title: s.title, working: s.working, agents, tip });
      groups.set(name, g);
    }
    const rows: WorkRow[] = [];
    for (const [id, g] of groups) {
      const counts = this.planCounts(g.folder);
      if (counts) rows.push(workRow(id, counts, g.sessions));
    }
    rows.sort((a, b) => b.sessions.length - a.sessions.length || b.agents - a.agents || a.title.localeCompare(b.title));
    const nSessions = rows.reduce((t, r) => t + r.sessions.length, 0);
    const nAgents = rows.reduce((t, r) => t + r.agents, 0);
    const headline = rows.length ? `${plural(rows.length, "work")} · ${plural(nSessions, "session")} · ${plural(nAgents, "agent")}` : "";
    return { on: true, headline, rows, empty, note };
  }
}

function workRow(id: string, counts: PlanCounts, sessions: readonly WorkSession[]): WorkRow {
  const ordered = [...sessions].sort((a, b) => Number(b.working) - Number(a.working) || b.agents - a.agents || a.title.localeCompare(b.title));
  const agents = ordered.reduce((t, s) => t + s.agents, 0);
  const working = ordered.filter((s) => s.working).length;
  const pct = counts.total ? Math.round((counts.done / counts.total) * 100) : 0;
  const next = counts.next ? `next: ${counts.next.id} ${counts.next.title}` : "";
  return {
    id,
    title: counts.title,
    pct,
    count: `${counts.done}/${counts.total}`,
    progress: counts.total ? `${pct}% done · ${100 - pct}% left` : "no stories yet",
    meta: `${plural(ordered.length, "session")} · ${working} working · ${plural(agents, "agent")}`,
    next,
    tip: [counts.title, `plan ${id} · ${counts.done} of ${counts.total} stories done`, next].filter(Boolean).join("\n"),
    agents,
    sessions: ordered,
  };
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
