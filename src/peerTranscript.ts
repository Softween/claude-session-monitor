/** Evidence of a peer message and the foreground Bash calls it interrupted. */
import * as fs from "fs";
import * as path from "path";
import { PROJECTS_DIR, readBytes, STOPPED_LINE } from "./core";

export function transcriptPath(sessionId: string | undefined, projectsDir = PROJECTS_DIR): string | null {
  if (!sessionId) return null;
  try {
    for (const d of fs.readdirSync(projectsDir)) {
      const p = path.join(projectsDir, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch {
    /* no projects dir */
  }
  return null;
}

function* transcriptLines(file: string, start: (size: number) => number, contains?: string) {
  const tail = readBytes(file, start)!;
  for (const line of tail.buf.toString("utf8").split("\n")) {
    if (!line || (contains && !line.includes(contains))) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") yield row;
    } catch {
      /* partial first or last line */
    }
  }
}

/** Poll the transcript tail (last 256 KB) for a line whose origin.msg_id is ours. */
export async function waitTranscript(file: string, msgId: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  let start = 0;
  try {
    start = Math.max(0, fs.statSync(file).size - 262144);
  } catch {
    /* read from 0 */
  }
  for (;;) {
    try {
      for (const line of transcriptLines(file, (size) => Math.min(size, start), msgId)) {
        if (line.origin?.msg_id === msgId) return true;
      }
    } catch {
      /* transcript briefly unreadable */
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export interface BashCall {
  toolId: string;
  messageId: string;
  at: number;
  commands: string[];
}

/** Our message in the transcript: its text, when the send began, and its id once the inbox gave one. */
export interface SentMessage {
  text: string;
  from: number;
  msgId?: string;
}

interface Scan {
  /** Claude Code put the message in the session's queue. A message it holds back for the user is never queued. */
  accepted: boolean;
  /** the model has the message */
  delivered: boolean;
  /** the turn ended on our stop; a background subagent keeps the session's status busy after that */
  stopped: boolean;
  open: BashCall[];
  /** when each command that keeps running was up: the time of its tool result, Infinity before one */
  background: number[];
  /** the time of the first line read, -Infinity when the whole file was */
  from: number;
}

export interface TurnEvidence extends Pick<Scan, "accepted" | "delivered" | "stopped"> {
  calls: BashCall[];
  /** a command that must keep running can be as young as these calls */
  background: boolean;
}

function addRewrite(calls: Map<string, BashCall>, attachment: any): void {
  if (attachment?.type !== "hook_success" || typeof attachment.stdout !== "string") return;
  if (attachment.hookEvent && attachment.hookEvent !== "PreToolUse") return;
  const call = calls.get(attachment.toolUseID);
  if (!call) return;
  try {
    const data = JSON.parse(attachment.stdout);
    const output = data?.hookSpecificOutput ?? data;
    if (output?.hookEventName && output.hookEventName !== "PreToolUse") return;
    const command = output?.updatedInput?.command;
    if (typeof command === "string" && command) call.commands.push(command);
  } catch {
    /* most hook output is plain text */
  }
}

/** Lines are not in time order: one from the queue or a hook can carry a stamp minutes older than its neighbours. */
const TAIL_SLACK_MS = 600_000;

/** Whether a command that must keep running can be as young as `earliest`; also when the lines read do not reach that far back. */
function backgroundSince({ background, from }: Scan, earliest: number): boolean {
  return background.some((up) => up >= earliest) || !(from <= earliest - TAIL_SLACK_MS);
}

function queued(row: any, sent: SentMessage): boolean {
  return row.type === "queue-operation" && row.operation === "enqueue" && typeof row.content === "string" &&
    row.content.includes('from-name="agent-fleet"') && row.content.includes(sent.text) && Date.parse(row.timestamp) >= sent.from;
}

const TAIL = 1024 * 1024;
/** The tools that can start a subagent, or wake one whose file was last written long ago. */
const AGENT_TOOLS = ["Agent", "Workflow", "Skill", "SendMessage"];

function scan(file: string, cutoff: number, sent?: SentMessage): Scan {
  const open = new Map<string, BashCall>();
  const background = new Map<string, number>();
  let accepted = false;
  let delivered = false;
  let stopped = false;
  let from: number | undefined;
  const start = (size: number) => {
    if (size <= TAIL) from = -Infinity;
    return Math.max(0, size - TAIL);
  };
  for (const row of transcriptLines(file, start)) {
    from ??= Date.parse(row.timestamp) || undefined;
    if (sent && queued(row, sent)) accepted = true;
    if (sent?.msgId && row.origin?.msg_id === sent.msgId) delivered = true;
    if (sent && row.type === "system" && row.content === STOPPED_LINE && Date.parse(row.timestamp) >= sent.from) stopped = true;
    addRewrite(open, row.attachment);
    const msg = row.message;
    if (!Array.isArray(msg?.content)) continue;
    const at = Date.parse(row.timestamp);
    for (const block of msg.content) {
      if (row.type === "user" && block?.type === "tool_result") {
        open.delete(block.tool_use_id);
        if (background.has(block.tool_use_id) || row.toolUseResult?.backgroundTaskId) background.set(block.tool_use_id, at);
      }
      if (row.type !== "assistant" || block?.type !== "tool_use" || typeof block.id !== "string" || !block.id) continue;
      // A new subagent runs its first command before it has a file. Its key is not the call's, so no result ends it.
      if (AGENT_TOOLS.includes(block.name)) background.set("agents of " + block.id, Infinity);
      if (block.name === "Monitor" || (block.name === "Bash" && block.input?.run_in_background)) background.set(block.id, Infinity);
      else if (block.name === "Bash" && at <= cutoff && typeof block.input?.command === "string" && block.input.command && msg.id) {
        open.set(block.id, { toolId: block.id, messageId: String(msg.id), at, commands: [block.input.command] });
      }
    }
  }
  return { accepted, delivered, stopped, open: [...open.values()], background: [...background.values()], from: from ?? Infinity };
}

/** `ps` gives whole seconds, so a shell of these calls can seem that much older. */
export function earliestStart(calls: BashCall[]): number {
  return Math.floor(Math.min(...calls.map((c) => c.at)) / 1000) * 1000;
}

/** Only calls started by the old turn qualify. Results and delivery evidence can arrive after cutoff. */
export function turnEvidence(file: string, cutoff: number, sent?: SentMessage): TurnEvidence {
  const lines = scan(file, cutoff, sent);
  const { accepted, delivered, stopped, open } = lines;
  const newest = open.reduce<BashCall | undefined>((latest, c) => !latest || c.at >= latest.at ? c : latest, undefined)?.messageId;
  const calls = open.filter((c) => c.messageId === newest);
  return { accepted, delivered, stopped, calls, background: calls.length > 0 && backgroundSince(lines, earliestStart(calls)) };
}

function changed(dir: string, since: number): boolean {
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return changed(file, since);
    return entry.isFile() && /^agent-.*\.jsonl$/.test(entry.name) && fs.statSync(file).mtimeMs >= since;
  });
}

/**
 * A subagent's shell is also a child of Claude: whether one can be as young as `earliest`, true when that cannot be read.
 * Its file gets the line of a command only seconds after the shell started, so what the file says proves nothing.
 */
export function subagentShell(transcript: string, now: number, earliest: number): boolean {
  const dir = path.join(transcript.replace(/\.jsonl$/, ""), "subagents");
  try {
    return changed(dir, Math.min(now - 3600_000, earliest));
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return err.code !== "ENOENT" || err.path !== dir;
  }
}
