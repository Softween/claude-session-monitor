/** Evidence of a peer message and the foreground Bash calls it interrupted. */
import * as fs from "fs";
import * as path from "path";
import { PROJECTS_DIR, readBytes } from "./core";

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

export interface TurnEvidence {
  delivered: boolean;
  calls: BashCall[];
  /** the message with the open calls also started a command that must keep running */
  background: boolean;
}

/** Only calls started by the old turn qualify. Results and delivery evidence can arrive after cutoff. */
export function turnEvidence(file: string, cutoff: number, msgId?: string): TurnEvidence {
  const open = new Map<string, BashCall>();
  const background = new Set<string>();
  let delivered = false;
  for (const row of transcriptLines(file, (size) => Math.max(0, size - 1024 * 1024))) {
    if (msgId && row.origin?.msg_id === msgId) delivered = true;
    addRewrite(open, row.attachment);
    const msg = row.message;
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (row.type === "user" && block?.type === "tool_result") open.delete(block.tool_use_id);
      if (row.type !== "assistant" || block?.type !== "tool_use") continue;
      if (block.name === "Monitor" || (block.name === "Bash" && block.input?.run_in_background)) background.add(msg.id);
      if (block.name !== "Bash") continue;
      const at = Date.parse(row.timestamp);
      const command = block.input?.command;
      if (!(at <= cutoff) || block.input?.run_in_background || typeof command !== "string" || !command) continue;
      if (typeof msg.id !== "string" || !msg.id || typeof block.id !== "string" || !block.id) continue;
      open.set(block.id, { toolId: block.id, messageId: msg.id, at, commands: [command] });
    }
  }
  const calls = [...open.values()];
  const newest = calls.reduce<BashCall | undefined>((latest, c) => !latest || c.at >= latest.at ? c : latest, undefined)?.messageId;
  return { delivered, calls: calls.filter((c) => c.messageId === newest), background: newest !== undefined && background.has(newest) };
}

function agentRunning(dir: string, since: number): boolean {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && agentRunning(file, since)) return true;
    if (!entry.isFile() || !/^agent-.*\.jsonl$/.test(entry.name) || fs.statSync(file).mtimeMs < since) continue;
    if (turnEvidence(file, Infinity).calls.length) return true;
  }
  return false;
}

/** A subagent's shell is also a child of Claude. If we cannot rule it out, require a command match. */
export function subagentBashOpen(transcript: string, now: number): boolean {
  const dir = path.join(transcript.replace(/\.jsonl$/, ""), "subagents");
  try {
    return agentRunning(dir, now - 3600_000);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return err.code !== "ENOENT" || err.path !== dir;
  }
}
