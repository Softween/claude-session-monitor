/**
 * stageVerify.ts - `dist/stage.cjs --verify`: stages a build, watches the open windows
 * take it and compares each with how it was before. A window takes back a build that
 * fails at the start (runtimeSwitch.ts); this looks at what only shows afterwards:
 * sessions that ended, rows that are gone or can no longer be opened, features in
 * error. When something got worse the build that ran before is staged again; without
 * one to go back to nothing is staged.
 * scripts/rollout.sh runs it on one computer after the other. No `vscode` import.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { newerVersion } from "./automationGate";
import { MONITOR_DIR, pidAlive } from "./core";
import { HEALTH_EVERY_MS, RECENT_FAIL_MS, parseHealth, type WindowHealth } from "./health";
import { buildOf, type Build } from "./loadRuntime";
import { stagedRuntimes, stageRuntime } from "./stagedRuntime";
import { readLiveSessions } from "./wakeTabs";

const FRESH_SEC = 90;
const TAKE_MS = 180_000; // a window takes a build once nothing it does would be cut off
const CHECK_MS = 90_000; // its row check comes with the second health beat after that
const AGAIN_MS = RECENT_FAIL_MS + HEALTH_EVERY_MS + 5_000; // a single failed step is forgotten by then
const POLL_MS = 3_000;
const EXTENSION = "softween.claude-code-session-monitor";

export interface Snapshot {
  at: number; // epoch seconds
  windows: WindowHealth[];
  silent: string[]; // the windows whose extension host runs but no longer writes its health file
  sessions: Map<string, number>; // the running sessions of Claude Code tabs: id -> pid
  rows: number; // of the list this computer hands on (machines.ts)
  rowsAt: number; // when it was written, epoch seconds; 0: never
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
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
    if (!is) {
      if (after.silent.includes(was.win)) out.push(`window ${was.win}: no longer reports`);
      continue; // else closed or crashed: see pending()
    }
    if (is.pid !== was.pid) out.push(`window ${is.win}: its extension host started anew`);
    for (const f of failing(is)) if (!failing(was).includes(f)) out.push(`window ${is.win}: ${f} in error`);
    if (was.rowCheck && lost(is) > lost(was)) out.push(`window ${is.win}: rows that cannot be opened`);
  }
  // One or two sessions end by themselves within minutes.
  const cut = cutSessions(before, after).length;
  if (cut >= 6 || (cut >= 3 && cut * 4 > before.sessions.size)) out.push("sessions were cut off");
  const listed = (s: Snapshot): boolean => s.at - s.rowsAt <= FRESH_SEC; // it is written only while another computer takes part
  if (listed(before) && after.windows.length) {
    if (!listed(after)) out.push("the list is no longer written");
    else if (before.rows >= 4 && after.rows * 2 < before.rows) out.push("half of the rows are gone");
  }
  return out;
}

/** Why a window that was open before is not checked yet; undefined: it runs `version` and its row check is there. */
export function pending(was: WindowHealth, after: Snapshot, version: string): string | undefined {
  const is = after.windows.find((w) => w.win === was.win);
  if (!is) return "gone"; // between two builds, closed, or crashed
  if (is.version !== version) return `runs ${is.version}`;
  return is.rowCheck || is.features.sessions !== "ok" ? undefined : "no row check yet";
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
  const at = nowMs / 1000;
  const running = files.map((n) => parseHealth(read(path.join(dir, n)))).filter((w): w is WindowHealth => !!w && pidAlive(w.pid) === true);
  const windows = running.filter((w) => at - w.ts <= FRESH_SEC);
  const silent = running.filter((w) => !windows.includes(w)).map((w) => w.win);
  const { rows, ts } = JSON.parse(read(path.join(MONITOR_DIR, "panel", "rows.json")) ?? '{"rows":[],"ts":0}') as { rows: unknown[]; ts: number };
  const live = readLiveSessions().filter((s) => s.entrypoint === "claude-vscode");
  return { at, windows, silent, sessions: new Map(live.map((s) => [s.sessionId, s.pid])), rows: rows.length, rowsAt: ts };
}

/** The build staged now, read with the loader's own checks (owner, mode, hash, not marked bad); undefined when it does not pass them. */
export function stagedBuild(dir: string): Build | undefined {
  const build = stagedRuntimes(0)(dir);
  return typeof build === "string" ? undefined : build;
}

/** The build to go back to: the newest one a window of `before` runs, staged or installed. A staged build no window took can be older than what runs. */
export function wayBack(dir: string, before: Snapshot, home = os.homedir()): Build | undefined {
  const running = new Set(before.windows.map((w) => w.version));
  const staged = stagedBuild(dir);
  const found = staged && running.has(staged.version) ? [staged] : [];
  for (const version of running) {
    for (const extensions of [".vscode", ".vscode-server"]) {
      const file = path.join(home, extensions, "extensions", `${EXTENSION}-${version}`, "dist", "runtime.js");
      if (fs.existsSync(file)) found.push(buildOf(file, fs.readFileSync(file), version));
    }
  }
  const base = (b: Build): string => b.version.split("+")[0];
  return found.length ? found.reduce((best, b) => (newerVersion(base(b), base(best)) ? b : best)) : undefined;
}

/** Stages `bytes` and checks it; resolves with the exit code: 0 every window runs it, 1 taken back or not staged, 2 a window has not taken it or could not be checked, 3 a window is gone. */
export async function stageAndVerify(dir: string, bytes: Buffer, baseVersion: string, say: (line: string) => void): Promise<number> {
  const before = look(Date.now());
  const back = wayBack(dir, before);
  if (before.windows.length && !back) {
    say(`not staged: no build to go back to (windows run ${before.windows.map((w) => w.version).join(", ")})`);
    return 1;
  }
  const { version, sha256 } = stageRuntime(dir, bytes, baseVersion, Date.now());
  say(`staged ${version}; ${before.windows.length} windows on ${[...new Set(before.windows.map((w) => w.version))].join(", ") || "-"}, ${before.sessions.size} sessions, ${before.rows} rows`);
  const badMark = path.join(dir, `bad-${sha256}.txt`);
  const goBack = (why: string): number => {
    say(`WORSE: ${why}`);
    if (back && back.version !== version) say(`back to ${stageRuntime(dir, Buffer.from(back.source, "utf8"), back.version.split("+")[0], Date.now()).version}`);
    return 1;
  };
  const taken = new Map<string, number>(); // when a window was first seen on the new build
  const start = Date.now();
  let after = before;
  let open = before.windows;
  while (open.length) {
    await sleep(POLL_MS);
    const now = Date.now();
    if (fs.existsSync(badMark)) return goBack(`a window took it back: ${fs.readFileSync(badMark, "utf8").trim()}`);
    after = look(now);
    for (const w of after.windows) if (w.version === version && !taken.has(w.win)) taken.set(w.win, now);
    open = before.windows.filter((w) => pending(w, after, version) !== undefined && now < (taken.has(w.win) ? (taken.get(w.win) ?? 0) + CHECK_MS : start + TAKE_MS));
  }
  let reasons = worse(before, after);
  if (reasons.length) {
    // One reading can catch a session that has just ended or a single failed step: only what a later beat shows too counts.
    await sleep(AGAIN_MS);
    after = look(Date.now());
    const again = worse(before, after);
    reasons = reasons.filter((r) => again.includes(r));
  }
  if (reasons.length) return goBack(reasons.join("; "));
  const cut = cutSessions(before, after);
  say(`${before.sessions.size - cut.length} of ${before.sessions.size} sessions in the same process, ${after.rows} rows`);
  let code = 0;
  for (const was of before.windows) {
    const why = pending(was, after, version);
    const check = after.windows.find((w) => w.win === was.win)?.rowCheck;
    if (why) code = Math.max(code, why === "gone" ? 3 : 2);
    say(`window ${was.win}: ${why ?? `runs it, ${check?.rows ?? 0} rows, ${check?.byName ?? 0} by name, ${check?.lost.length ?? 0} cannot be opened`}`);
  }
  return code;
}
