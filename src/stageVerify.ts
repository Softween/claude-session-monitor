/**
 * stageVerify.ts - `dist/stage.cjs --verify`: stages a build, watches the open windows
 * take it and compares each with how it was before. A window takes back a build that
 * fails at the start (runtimeSwitch.ts); this looks at what only shows afterwards:
 * sessions that ended, rows that are gone or can no longer be opened, features in
 * error. When something got worse the build that ran before is staged again.
 * scripts/rollout.sh runs it on one computer after the other. No `vscode` import.
 */
import * as fs from "fs";
import * as path from "path";
import { MONITOR_DIR, pidAlive } from "./core";
import { parseHealth, type WindowHealth } from "./health";
import type { Build } from "./loadRuntime";
import { stagedRuntimes, stageRuntime } from "./stagedRuntime";
import { readLiveSessions } from "./wakeTabs";

const FRESH_SEC = 90;
const TAKE_MS = 180_000; // a window waits until nothing it does is cut off
const POLL_MS = 3_000;

export interface Snapshot {
  windows: WindowHealth[];
  sessions: Map<string, number>; // the running sessions of Claude Code tabs: id -> pid
  rows: number; // of the list this computer hands on (machines.ts)
}

const failing = (w: WindowHealth): string[] => Object.keys(w.features).filter((f) => w.features[f] === "error");
const lost = (w: WindowHealth): number => w.rowCheck?.lost.length ?? 0;

/** The sessions of `before` that ended or run in another process now. */
export function cutSessions(before: Snapshot, after: Snapshot): string[] {
  return [...before.sessions].filter(([sid, pid]) => after.sessions.get(sid) !== pid).map(([sid]) => sid);
}

/** What got worse from `before` to `after`; empty: the build can stay. */
export function worse(before: Snapshot, after: Snapshot): string[] {
  const out: string[] = [];
  for (const was of before.windows) {
    const is = after.windows.find((w) => w.win === was.win);
    if (!is) continue; // the user closed it
    const errors = failing(is).filter((f) => !failing(was).includes(f));
    if (errors.length) out.push(`window ${is.win}: ${errors.join(", ")} in error`);
    if (lost(is) > lost(was)) out.push(`window ${is.win}: ${lost(is)} rows cannot be opened, ${lost(was)} before`);
  }
  // One or two sessions end by themselves within minutes.
  const cut = cutSessions(before, after).length;
  if (cut >= 3 && cut * 4 > before.sessions.size) out.push(`${cut} of ${before.sessions.size} sessions were cut off`);
  if (before.rows >= 4 && after.rows * 2 < before.rows) out.push(`${after.rows} rows, ${before.rows} before`);
  return out;
}

function look(nowMs: number): Snapshot {
  const read = (file: string): string | undefined => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  };
  const dir = path.join(MONITOR_DIR, "health");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
  const windows = files.map((n) => parseHealth(read(path.join(dir, n)))).filter((w): w is WindowHealth => !!w && nowMs / 1000 - w.ts <= FRESH_SEC && pidAlive(w.pid) === true);
  const { rows } = JSON.parse(read(path.join(MONITOR_DIR, "panel", "rows.json")) ?? '{"rows":[]}') as { rows: unknown[] };
  const live = readLiveSessions().filter((s) => s.entrypoint === "claude-vscode");
  return { windows, sessions: new Map(live.map((s) => [s.sessionId, s.pid])), rows: rows.length };
}

/** The build staged now, to go back to, read with the loader's own checks (owner, mode, hash, not marked bad); undefined when it does not pass them. */
export function previousBuild(dir: string): Build | undefined {
  const build = stagedRuntimes(0)(dir);
  return typeof build === "string" ? undefined : build;
}

/** Stages `bytes` and checks it; resolves with the exit code: 0 it runs, 1 it was taken back, 2 a window has not taken it yet. */
export async function stageAndVerify(dir: string, bytes: Buffer, baseVersion: string, say: (line: string) => void): Promise<number> {
  const previous = previousBuild(dir);
  const before = look(Date.now());
  const { version, sha256 } = stageRuntime(dir, bytes, baseVersion, Date.now());
  say(`staged ${version}; ${before.windows.length} windows on ${[...new Set(before.windows.map((w) => w.version))].join(", ") || "-"}, ${before.sessions.size} sessions, ${before.rows} rows`);
  const badMark = path.join(dir, `bad-${sha256}.txt`);
  const over = Date.now() + TAKE_MS;
  let after = before;
  let waiting = before.windows;
  while (waiting.length && Date.now() < over && !fs.existsSync(badMark)) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    after = look(Date.now());
    // The row check of a window comes with its second health beat; a build without one never has it.
    waiting = after.windows.filter((w) => before.windows.some((b) => b.win === w.win) && (w.version !== version || (!w.rowCheck && w.features.sessions === "ok" && Date.now() < over - TAKE_MS / 2)));
  }
  if (fs.existsSync(badMark)) {
    say(`a window took it back: ${fs.readFileSync(badMark, "utf8").trim()}`);
  }
  const reasons = fs.existsSync(badMark) ? ["it failed at the start"] : worse(before, after);
  const cut = cutSessions(before, after);
  if (!reasons.length) {
    say(`${after.windows.filter((w) => w.version === version).length} of ${before.windows.length} windows run ${version}; ${before.sessions.size - cut.length} of ${before.sessions.size} sessions in the same process, ${after.rows} rows`);
    for (const w of after.windows) say(`window ${w.win}: ${w.rowCheck ? `${w.rowCheck.rows} rows, ${w.rowCheck.byName} by name, ${w.rowCheck.lost.length} cannot be opened` : "no row check"}`);
    return waiting.length ? 2 : 0;
  }
  say(`WORSE: ${reasons.join("; ")}`);
  if (previous && previous.version !== version) say(`back to ${stageRuntime(dir, Buffer.from(previous.source, "utf8"), previous.version.split("+")[0], Date.now()).version}`);
  else say("no checked earlier build to go back to; an empty dev.runtimeDir returns to the installed one");
  return 1;
}
