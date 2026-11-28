/**
 * cockpit.ts — Claude sessions hosted by the Cockpit panel. The panel runs them in
 * its own daemon and shows them in webview tabs, not in Claude Code tabs, and the
 * daemon keeps a state file listing every session it holds (sessions.json,
 * version 1). The refresh reads it here, again only when its mtime or size
 * changed, and checks on every read that the daemon's pid still runs.
 *
 * A Claude row of a listed session is marked `host: "cockpit"`, and the file fills
 * in what the hooks cannot know: a question open in the panel, a CLI the panel put
 * to sleep (hibernated) or that ended. A listed session no Claude row shows gets a
 * row from the file. Such a row is focused through the panel's command line
 * (`cockpit focus <id>`), never through tab titles, tab indexes, terminals or
 * keystrokes, and cannot be typed into, killed or resumed in a terminal.
 *
 * Without the file nothing is watched and nothing changes. No `vscode` import.
 */
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { humanizeAge, pidAlive } from "../core";
import { defaultCapabilities, sessionKey, type SessionBucket, type SessionCapabilities, type SessionView } from "./types";

export type CockpitSessionState = "idle" | "running" | "waiting" | "hibernated" | "dead";

export interface CockpitSession {
  sessionId: string;
  cliPid: number | null; // the CLI running it for the panel, null while none does
  cwd: string;
  state: CockpitSessionState;
  closedAt: number | null; // epoch ms the latest turn finished
  window: { name: string; pid: number } | null; // the VS Code window whose tab shows it
}

export interface CockpitSnapshot {
  updatedAtMs: number;
  sessions: CockpitSession[];
}

export type CockpitParse =
  | { ok: true; pid: number; snapshot: CockpitSnapshot; skipped: number }
  | { ok: false; reason: string };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FOCUS_TIMEOUT_MS = 3_000;

const EMPTY: CockpitSnapshot = { updatedAtMs: 0, sessions: [] };
const STATES: ReadonlySet<string> = new Set(["idle", "running", "waiting", "hibernated", "dead"]);

/** The state file: `$COCKPIT_STATE_DIR/sessions.json` when that is an absolute path, else under ~/.claude/state/cockpit. */
export function cockpitStateFile(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const dir = env.COCKPIT_STATE_DIR;
  return path.join(dir && path.isAbsolute(dir) ? dir : path.join(home, ".claude", "state", "cockpit"), "sessions.json");
}

const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

function parseRow(row: unknown): CockpitSession | undefined {
  if (!row || typeof row !== "object") return undefined;
  const o = row as Record<string, unknown>;
  if (typeof o.sessionId !== "string" || !UUID_RE.test(o.sessionId)) return undefined;
  if (typeof o.cwd !== "string" || !o.cwd || typeof o.state !== "string" || !STATES.has(o.state)) return undefined;
  const cliPid = o.cliPid === null ? null : isPid(o.cliPid) ? o.cliPid : undefined;
  const closedAt = o.closedAt === null ? null : typeof o.closedAt === "number" && Number.isFinite(o.closedAt) ? o.closedAt : undefined;
  const w = o.window as Record<string, unknown> | null | undefined;
  const window = w === null ? null : w && typeof w === "object" && typeof w.name === "string" && isPid(w.pid) ? { name: w.name, pid: w.pid } : undefined;
  if (cliPid === undefined || closedAt === undefined || window === undefined) return undefined;
  return { sessionId: o.sessionId, cliPid, cwd: o.cwd, state: o.state as CockpitSessionState, closedAt, window };
}

/** The file's sessions, one per id; a malformed or repeated row is skipped and counted, a file this reader does not know reads nothing. */
export function parseCockpitState(text: string): CockpitParse {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (!doc || typeof doc !== "object") return { ok: false, reason: "not an object" };
  const d = doc as Record<string, unknown>;
  if (d.version !== 1) return { ok: false, reason: "version is not 1" };
  if (!isPid(d.pid)) return { ok: false, reason: "no daemon pid" };
  const updatedAtMs = typeof d.updatedAt === "string" ? Date.parse(d.updatedAt) : NaN;
  if (!Number.isFinite(updatedAtMs)) return { ok: false, reason: "no updatedAt" };
  if (!Array.isArray(d.sessions)) return { ok: false, reason: "no sessions list" };
  const sessions: CockpitSession[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const row of d.sessions) {
    const s = parseRow(row);
    if (!s || seen.has(s.sessionId)) {
      skipped++;
      continue;
    }
    seen.add(s.sessionId);
    sessions.push(s);
  }
  return { ok: true, pid: d.pid, snapshot: { updatedAtMs, sessions }, skipped };
}

export interface CockpitReaderDeps {
  file: string;
  log: (line: string) => void;
  alive?: (pid: number) => boolean; // default: process.kill(pid, 0) finds a process
  stat?: (file: string) => Promise<{ mtimeMs: number; size: number } | null>;
  readFile?: (file: string) => Promise<string>;
}

const statFile = (file: string) => fs.promises.stat(file).then((st) => ({ mtimeMs: st.mtimeMs, size: st.size }), () => null);
const readText = (file: string) => fs.promises.readFile(file, "utf8");

/** Reads the state file on each refresh; parses it again only after its mtime or size changed, so a problem is logged once per version. */
export class CockpitStateReader {
  private seen: { mtimeMs: number; size: number; parsed: CockpitParse } | undefined;

  constructor(private readonly deps: CockpitReaderDeps) {}

  /** The sessions the daemon holds now: none without the file, with a file it cannot use, or once its daemon is gone. Never throws. */
  async read(): Promise<CockpitSnapshot> {
    const st = await (this.deps.stat ?? statFile)(this.deps.file);
    if (!st) {
      this.seen = undefined;
      return EMPTY;
    }
    if (!this.seen || this.seen.mtimeMs !== st.mtimeMs || this.seen.size !== st.size) {
      const parsed = await (this.deps.readFile ?? readText)(this.deps.file).then(parseCockpitState, (e: NodeJS.ErrnoException) => ({
        ok: false as const,
        reason: `unreadable (${e?.code ?? "error"})`,
      }));
      this.seen = { mtimeMs: st.mtimeMs, size: st.size, parsed };
      if (!parsed.ok) this.deps.log(`cockpit: state file ignored (${parsed.reason}): no cockpit session shown`);
      else if (parsed.skipped) this.deps.log(`cockpit: ${parsed.skipped} malformed or repeated session row(s) skipped`);
    }
    const parsed = this.seen.parsed;
    if (!parsed.ok || !(this.deps.alive ?? ((pid: number) => pidAlive(pid) === true))(parsed.pid)) return EMPTY;
    return parsed.snapshot;
  }
}

/** A message from the phone would reach the CLI behind the panel's back: a cockpit row takes messages only through the panel. */
export function cockpitSendRefusal(v: Pick<SessionView, "host">): string | undefined {
  return v.host === "cockpit" ? "this session runs in the Cockpit panel; send the message from there" : undefined;
}

/** A cockpit row has no Claude Code tab or terminal to type into, kill or resume in. */
const HOSTED_CAPS: Partial<SessionCapabilities> = { focus: true, resume: false, kill: false, bulkInput: false };

/** What the file says that the hooks cannot: a question open in the panel, a CLI the panel stopped, or one that ended. */
const FILE_SUB: Partial<Record<CockpitSessionState, string>> = { waiting: "waiting for you", hibernated: "hibernated", dead: "CLI ended" };

/** A file-only row's bucket and status. */
const FILE_ROW: Record<CockpitSessionState, { bucket: SessionBucket; sub: string }> = {
  running: { bucket: "working", sub: "working" },
  idle: { bucket: "attention", sub: "your turn" },
  waiting: { bucket: "attention", sub: "waiting for you" },
  hibernated: { bucket: "attention", sub: "hibernated" },
  dead: { bucket: "attention", sub: "CLI ended" },
};

function markHosted(v: SessionView, s: CockpitSession): SessionView {
  const sub = FILE_SUB[s.state];
  const fill = sub && v.bucket !== "limited" && v.sub !== "API error"; // a limit or an API error says more
  const filled = fill ? { ...v, bucket: "attention" as const, sub, stale: false, tooltip: v.tooltip.replace(`status: ${v.sub}`, `status: ${sub}`) } : v;
  return {
    ...filled,
    host: "cockpit",
    capabilities: { ...filled.capabilities, ...HOSTED_CAPS },
    tooltip: `${filled.tooltip}\nhost: cockpit (${s.state})`,
  };
}

function fileRow(s: CockpitSession, updatedAtMs: number, now: number): SessionView {
  const { bucket, sub } = FILE_ROW[s.state];
  const title = `session ${s.sessionId.slice(0, 8)}`;
  const lastActivityMs = s.closedAt ?? updatedAtMs;
  const cwdLabel = path.basename(s.cwd);
  const age = humanizeAge(now - lastActivityMs / 1000);
  const tip = [title, "provider: Claude", `status: ${sub}`, `cwd: ${s.cwd}`, s.window ? `window: ${s.window.name}` : "", `id: ${s.sessionId}`];
  return {
    key: sessionKey("claude", s.sessionId),
    provider: "claude",
    host: "cockpit",
    sessionId: s.sessionId,
    title,
    bucket,
    sub,
    detail: [age, cwdLabel].filter(Boolean).join(" · "),
    tooltip: [...tip.filter(Boolean), `host: cockpit (${s.state})`].join("\n"),
    capabilities: defaultCapabilities("claude", HOSTED_CAPS),
    cwd: s.cwd,
    cwdLabel,
    lastActivityMs,
    ...(s.cliPid !== null ? { pid: s.cliPid } : {}),
    stale: false,
    matchLabels: [title],
  };
}

export interface CockpitMergeOpts {
  now: number; // epoch seconds
  workspaceCwd?: string; // when set, a file-only row shows only for a session in this folder (as collectSessions)
}

/**
 * One Claude row per session: the row of a session the panel holds is marked, and a
 * held session no row shows gets one from the file. Without sessions `views` comes back as is.
 */
export function mergeCockpitSessions(views: SessionView[], snapshot: CockpitSnapshot, opts: CockpitMergeOpts): SessionView[] {
  if (snapshot.sessions.length === 0) return views;
  const held = new Map(snapshot.sessions.map((s) => [s.sessionId, s] as const));
  const shown = new Set<string>();
  const merged = views.map((v) => {
    const s = v.provider === "claude" ? held.get(v.sessionId) : undefined;
    if (!s) return v;
    shown.add(s.sessionId);
    return markHosted(v, s);
  });
  for (const s of snapshot.sessions) {
    if (shown.has(s.sessionId) || (opts.workspaceCwd && s.cwd !== opts.workspaceCwd)) continue;
    merged.push(fileRow(s, snapshot.updatedAtMs, opts.now));
  }
  return merged;
}

type ExecError = Error & { code?: string | number | null; killed?: boolean };
export type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number; shell: false; windowsHide: true; encoding: "utf8" },
  callback: (error: ExecError | null, stdout: string, stderr: string) => void,
) => unknown;

export type FocusResult = { ok: true } | { ok: false; message: string };

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The panel's command line: ~/.claude/bin/cockpit when it is an executable file, else `cockpit` on PATH. */
export function cockpitBinary(home: string = os.homedir(), executable: (file: string) => boolean = isExecutableFile): string {
  const own = path.join(home, ".claude", "bin", "cockpit");
  return executable(own) ? own : "cockpit";
}

function focusFailure(error: ExecError, output: string): string {
  if (error.code === "ENOENT") return "Cockpit: its command line (cockpit) was not found.";
  if (error.killed) return `Cockpit did not answer within ${FOCUS_TIMEOUT_MS / 1000} s.`;
  if (/\bno-window\b|no window attached/i.test(output)) return "Cockpit: no window with a Cockpit tab is open to show this session.";
  if (error.code === 3) return "Cockpit is not running.";
  const code = /^cockpit: ([a-z-]+):/m.exec(output)?.[1];
  return `Cockpit could not show this session${code ? ` (${code})` : ""}.`;
}

/** Runs `cockpit focus <id>` (no shell, a UUID id only, 3 s at most): the panel shows the session's tab and gives it the keyboard focus. */
export function focusCockpitSession(sessionId: string, run: ExecFileLike = execFile, binary: string = cockpitBinary()): Promise<FocusResult> {
  if (!UUID_RE.test(sessionId)) return Promise.resolve({ ok: false, message: "Cockpit: this session id is not a UUID." });
  return new Promise((resolve) => {
    run(binary, ["focus", sessionId], { timeout: FOCUS_TIMEOUT_MS, shell: false, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, message: focusFailure(error, `${stderr}\n${stdout}`) } : { ok: true });
    });
  });
}

export interface CockpitFocusDeps {
  warn: (message: string) => void;
  log: (line: string) => void;
  focus?: (sessionId: string) => Promise<FocusResult>; // default focusCockpitSession
}

/**
 * Shows a cockpit row through the panel and returns true, also when that failed
 * (the user gets the message): a cockpit row never falls back to tabs, terminals or
 * keystrokes. Any other row returns false and the caller's own path runs.
 */
export async function focusIfCockpit(v: Pick<SessionView, "host" | "sessionId">, deps: CockpitFocusDeps): Promise<boolean> {
  if (v.host !== "cockpit") return false;
  const r = await (deps.focus ?? focusCockpitSession)(v.sessionId);
  deps.log(`cockpit: focus ${v.sessionId.slice(0, 8)} ${r.ok ? "done" : `failed: ${r.message}`}`);
  if (!r.ok) deps.warn(r.message);
  return true;
}
