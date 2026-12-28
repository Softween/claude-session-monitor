/**
 * A priority "now" message cuts a Claude turn, except while a foreground
 * Bash call runs. Only that shell's process group may receive SIGTERM, and
 * only once the session took the message.
 */
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { setTimeout as delay } from "timers/promises";
import { MONITOR_DIR } from "./core";
import { readSessionRecord, sendToSession, type PeerSendOk, type PeerSendResult, type SessionRecord } from "./peerSend";
import { earliestStart, subagentShell, transcriptPath, turnEvidence, type BashCall, type SentMessage, type TurnEvidence } from "./peerTranscript";
import type { SessionView } from "./providers/types";
import { PS } from "./remote";
import type { CommandOutcome } from "./remoteBridge";
import { canStart, TIMED_OUT } from "./remoteForward";
import { FLEET_STOP, sanitizeRemoteLine } from "./remoteInput";

const WAIT_MS = 15_000;
const POLL_MS = 500;
const timedOut = { ok: false, message: TIMED_OUT };

export interface InterruptDeps {
  send: typeof sendToSession;
  /** the installed hook.py knows the stop message; an older one would hand it to the model as a prompt */
  hookStops(): boolean;
  record(pid: number): SessionRecord | undefined;
  locate(sessionId: string): string | null;
  ps(args: string[], signal: AbortSignal, timeout: number): Promise<string>;
  kill(pid: number, signal: "SIGTERM"): void;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

const nodeDeps: InterruptDeps = {
  send: sendToSession,
  hookStops: () => {
    try {
      return fs.readFileSync(path.join(MONITOR_DIR, "hook.py"), "utf8").includes("fleet-stop");
    } catch {
      return false;
    }
  },
  record: readSessionRecord,
  locate: transcriptPath,
  ps: (args, signal, timeout) => new Promise((resolve) => {
    const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
    execFile(PS, args, { env, signal, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? "" : out));
  }),
  kill: (pid, signal) => process.kill(pid, signal),
  now: Date.now,
  sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
};

interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  start: number;
  command: string;
}

const FIELDS = "pid=,ppid=,pgid=,lstart=,command=";

function processes(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const parts = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line);
    if (!parts) continue;
    const [, pid, ppid, pgid, stamp, command] = parts;
    const start = Date.parse(stamp + " UTC");
    if (Number.isFinite(start)) rows.push({ pid: +pid, ppid: +ppid, pgid: +pgid, start, command });
  }
  return rows;
}

/**
 * The command without what our hooks put into it: a first line that only sources a file under ~/.claude, and `rtk`
 * before a program. The transcript names a rewrite only once the command ended.
 */
function unhooked(shell: string): string {
  const lines = shell.replace(/\\012/g, "\n").split("\n");
  if (/^'?source /.test(lines[0]) && lines[0].includes("/.claude/") && !/[;&|]/.test(lines[0])) lines.shift();
  return lines.join("\n").replace(/(^'?|[;&|(\n][ \t]*)rtk /g, "$1");
}

function normalized(command: string): string {
  return command.replace(/<\s*\/dev\/null|\\[0-7]{3}|[^A-Za-z0-9]/g, "");
}

/** The whole command, as the model wrote it or as a hook rewrote it: part of one also fits other commands. */
function matches(command: string, calls: BashCall[]): boolean {
  const start = command.indexOf("eval ");
  const end = command.lastIndexOf(" && pwd -P >|");
  if (start < 0 || end <= start) return false;
  // The shell can put the stdin redirect inside the quoted eval argument.
  const shell = command.slice(start + 5, end);
  const bodies = [normalized(shell), normalized(unhooked(shell))];
  return calls.some((call) => call.commands.some((text) => normalized(text) !== "" && bodies.includes(normalized(text))));
}

// shortcut: a subagent that runs the very same command while the turn's own shell is not up is taken for it, needs a mark on the process
function candidate(rows: ProcessRow[], parent: ProcessRow, { calls, background }: TurnEvidence, exact: boolean): ProcessRow | undefined {
  const earliest = earliestStart(calls);
  let possible = rows.filter((r) =>
    r.ppid === parent.pid && r.pid > 1 && r.pid !== parent.pid && r.pid === r.pgid && r.pgid !== parent.pgid &&
    r.start >= earliest && r.command.includes("/.claude/shell-snapshots/"));
  if (possible.length === 0) return undefined;
  if (possible.length > 1 || background || exact) {
    possible = possible.filter((r) => matches(r.command, calls));
  }
  return possible.length === 1 ? possible[0] : undefined;
}

interface Turn {
  sent: PeerSendOk;
  message: SentMessage;
  cutoff: number;
  end: number;
  signal: AbortSignal;
  signalled: Set<number>;
}

function statusOf(sent: PeerSendOk, deps: InterruptDeps): string | undefined {
  const rec = deps.record(sent.pid);
  if (rec?.pid !== sent.pid || rec.sessionId !== sent.sessionId || rec.procStart !== sent.procStart) return undefined;
  return rec.status;
}

function unchanged(rows: ProcessRow[], prev: ProcessRow): boolean {
  return rows.some((r) => r.pid === prev.pid && r.ppid === prev.ppid && r.pgid === prev.pgid && r.start === prev.start);
}

async function stopBash(turn: Turn, calls: BashCall[], file: string, deps: InterruptDeps): Promise<void> {
  const { sent, signal, end, signalled } = turn;
  const remaining = end - deps.now();
  if (signal.aborted || remaining <= 0) return;
  const rows = processes(await deps.ps(["-axwwo", FIELDS], signal, remaining));
  if (signal.aborted || deps.now() >= end) return;
  const parent = rows.find((p) => p.pid === sent.pid);
  if (!parent || (sent.procStart && Date.parse(sent.procStart + " UTC") !== parent.start)) return;

  // ps can take time. A result or the incoming message may already have ended the old call.
  const current = turnEvidence(file, turn.cutoff, turn.message);
  if (current.delivered || current.calls.length !== calls.length || current.calls.some((c, i) => c.toolId !== calls[i].toolId)) return;
  const exact = signalled.size > 0 || subagentShell(file, deps.now(), earliestStart(calls));
  const shell = candidate(rows, parent, current, exact);
  if (!shell || signalled.has(shell.pid)) return;
  const args = ["-ww", "-p", [parent.pid, shell.pid].join(","), "-o", FIELDS];
  const left = end - deps.now();
  if (signal.aborted || left <= 0) return;
  const fresh = processes(await deps.ps(args, signal, left));
  if (!unchanged(fresh, parent) || !unchanged(fresh, shell) || statusOf(sent, deps) !== "busy") return;
  if (signal.aborted || deps.now() >= end) return;
  signalled.add(shell.pid);
  deps.kill(-shell.pgid, "SIGTERM");
}

function pending(stop: boolean, open: boolean): CommandOutcome {
  if (open) {
    const message = stop
      ? "stop delivered; the turn ends when the running command ends"
      : "message delivered; it is read when the running command ends";
    return { ok: true, message };
  }
  return stop
    ? { ok: false, message: "the turn did not stop within 15 s" }
    : { ok: true, message: "delivered via inbox (pending in the session)" };
}

async function observe(turn: Turn, stop: boolean, path: string | undefined, deps: InterruptDeps): Promise<CommandOutcome> {
  const { sent, message, cutoff, end, signal } = turn;
  let file = path;
  let working = sent.status === "busy";
  while (!signal.aborted) {
    const now = deps.now();
    const status = statusOf(sent, deps);
    if (status === "idle" || status === "shell") {
      if (stop) return { ok: true, message: "turn stopped" };
      working = false; // Never target a later turn while waiting for confirmation.
    }
    let open = false;
    try {
      if (!file && sent.sessionId) file = deps.locate(sent.sessionId) ?? undefined;
      if (file) {
        const { accepted, delivered, stopped, calls } = turnEvidence(file, cutoff, message);
        if (stop && stopped) return { ok: true, message: "turn stopped" };
        if (!stop && delivered) return { ok: true, message: "turn interrupted; message delivered" };
        open = working && accepted && calls.length > 0;
        if (open && !delivered && status === "busy" && now < end) await stopBash(turn, calls, file, deps);
      }
    } catch {
      /* A transcript can be between writes or a process already gone. Recheck on the next poll. */
    }
    if (signal.aborted) return timedOut;
    if (now >= end) return pending(stop, open);
    const wait = Math.min(now + POLL_MS, end) - deps.now();
    if (wait > 0) await deps.sleep(wait, signal);
  }
  return timedOut;
}

export async function interruptTurn(
  session: Pick<SessionView, "pid" | "sessionId" | "transcriptPath">,
  text: string | null | undefined,
  signal: AbortSignal,
  deadline: number,
  deps: InterruptDeps = nodeDeps,
): Promise<CommandOutcome> {
  const stop = text == null;
  const checked = text == null ? { ok: true as const, line: FLEET_STOP } : sanitizeRemoteLine(text);
  if (!checked.ok) return { ok: false, message: "not delivered via inbox: " + checked.reason };
  if (stop && !deps.hookStops()) return { ok: false, message: "turn could not be stopped: hook.py on this Mac is out of date" };
  if (signal.aborted || !canStart(deadline, deps.now())) return timedOut;
  const { pid, sessionId } = session;
  const from = deps.now();
  let sent: PeerSendResult;
  try {
    sent = await deps.send({
      pid, sessionId, text: checked.line, name: "agent-fleet", priority: "now", timeoutMs: 5000, requireBusy: stop, signal,
    });
  } catch (e) {
    return signal.aborted ? timedOut : { ok: false, message: "turn could not be stopped: " + String(e) };
  }
  const cutoff = deps.now();
  if (signal.aborted) return timedOut;
  if (!sent.ok) return { ok: false, message: sent.code === "idle" ? sent.error : "turn could not be stopped: " + sent.error };
  const end = Math.min(deadline, cutoff + WAIT_MS);
  const message = { text: checked.line, from, msgId: sent.msgId };
  return observe({ sent, message, cutoff, end, signal, signalled: new Set() }, stop, session.transcriptPath, deps);
}
