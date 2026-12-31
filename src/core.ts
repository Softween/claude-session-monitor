/**
 * core.ts — pure Node data layer for the Claude provider.
 *
 * No `vscode` import lives here on purpose: this module is unit-testable on its
 * own (see verify.ts) and is consumed by runtime.ts for the UI.
 *
 * Data sources, merged per session id:
 *   1. ~/.claude/session-monitor/<id>.json  — live state written by hook.py
 *      (working / idle / waiting / ended) plus the Notification message.
 *   2. ~/.claude/projects/.../<id>.jsonl    — the transcript; its TAIL gives the
 *      session title (ai-title), the newest CONVERSATIONAL activity, the session
 *      entrypoint, and "limited" detection (isApiErrorMessage + 429).
 *
 * Only interactive sessions are shown. The discriminator is `entrypoint`:
 *   claude-vscode / cli = real tabs;  sdk-cli / sdk-py = claude-mem observers
 *   and SDK subagents (filtered out).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  defaultCapabilities,
  sessionKey,
  type ClosingKind,
  type LimitKind,
  type ClosingStatus,
  type SessionBucket,
  type SessionHookStatus,
  type SessionView,
} from "./providers/types";
import type { RemoteSession } from "./remoteTabs";
import { INTERRUPTED, MOVED, WATCH_FRESH_SEC, pendingTiming, timingNote } from "./closingBuckets";
import { planNames } from "./works";

export type { AgentProvider, ClosingKind, ClosingStatus, SessionView } from "./providers/types";

export const HOME = os.homedir();
/** what Claude Code writes when scripts/hook.py ends a turn on the phone's stop */
export const STOPPED_LINE = "Operation stopped by hook: Turn stopped from Agent Fleet";
export const MONITOR_DIR = path.join(HOME, ".claude", "session-monitor");
export const PROJECTS_DIR = path.join(HOME, ".claude", "projects");
export const SETTINGS_FILE = path.join(HOME, ".claude", "settings.json");

const MAX_TAIL = 512 * 1024; // bytes of transcript tail to read
const MAX_TAIL_GROW = 4 * 1024 * 1024; // grown window when a huge last line hides the conv line
const STALE_SECONDS = 120;
const TOOL_STALE_SECONDS = 11 * 60; // while a tool runs nothing is written; Claude Code ends a command after 10 minutes at the latest

export const DEFAULT_ENTRYPOINTS = ["claude-vscode", "cli"];
const EXCLUDED_DIR_HINTS = ["observer-sessions", "claude-mem"];

export type Bucket = SessionBucket;

export type ConvKind =
  | "end_turn"
  | "tool_use"
  | "tool_result"
  | "user_text"
  | "assistant_other"
  | "api_error"
  | "none";

export type HookStatus = SessionHookStatus;

export interface LimitInfo {
  kind: LimitKind;
  label: string; // the row's sub-status: "session limit", "weekly limit", "Fable limit", "rate limited"
  text: string;
  resetText?: string;
  status?: number;
}

export interface TxInfo {
  title?: string;
  customTitle?: string; // the tab label set by /rename or `relay title` (custom-title record)
  lastPrompt?: string;
  ownerId?: string; // account id of the newest session-owner row (Claude Code 2.1.346+)
  entrypoint?: string;
  convTs: number; // epoch seconds of newest user/assistant line
  convKind: ConvKind;
  convType?: "user" | "assistant";
  ownTs?: number; // epoch seconds of the newest real reply or prompt the user typed: work done here, not in a new tab
  userTs?: number; // ...of the newest prompt the user typed
  recordedTs?: number; // ...of the newest message Claude Code only recorded (queueTranscriptOnly)
  limit?: LimitInfo; // set only when convKind === "api_error" AND status 429
  activityTs: number; // newest ts across all lines (incl. hook/meta attachments)
  mtimeMs: number;
  sizeBytes: number;
  cwd?: string;
  model?: string; // model id of the newest assistant line (message.model)
  effort?: string; // reasoning effort of the newest real assistant line (top-level `effort`)
  closing?: ClosingStatus; // closing status line of the newest end_turn text
  openTurn?: boolean; // the newest turn has no final answer yet and the user did not stop it (turnOpen)
  askPending?: boolean; // the newest tool_use is AskUserQuestion and no tool_result answered it yet
  toolRunning?: boolean; // a tool call of the newest reply has no tool_result yet
  toolRefs?: string[]; // paths and commands of the newest tool calls, oldest first (projectOf)
  planRefs?: string[]; // plan folder names the tool calls named, oldest first (works.ts)
}

export const BUCKET_ORDER: Record<Bucket, number> = {
  limited: 0,
  attention: 1,
  working: 2,
  ended: 3,
  unknown: 4,
};

// ---------------------------------------------------------------------------
// Hook status files
// ---------------------------------------------------------------------------

/** What readHookStatuses read from each file, by file name, with the stat it read it at. */
export type HookCache = Map<string, { mtimeMs: number; size: number; ino: number; record?: HookStatus }>;

/** The hook record in file `f` of the monitor dir, else undefined. */
function hookRecordOf(f: string, raw: string): HookStatus | undefined {
  try {
    const obj = JSON.parse(raw) as HookStatus;
    const transcript = typeof obj?.transcript_path === "string" ? obj.transcript_path : "";
    const belongsToCodex = obj?.provider === "codex" || /[/\\]\.codex[/\\]/.test(transcript);
    // hook.py names a record `<session_id>.json`. Other files here may carry a
    // session id too (statusline.sh's statusline-last-raw.json) but are no record.
    if (obj && obj.session_id && f === `${obj.session_id}.json` && !belongsToCodex) return { ...obj, provider: "claude" };
  } catch {
    // ignore unreadable/partial files
  }
  return undefined;
}

/**
 * The hook records in `dir`, read with fs.promises. The monitor's own state
 * files (token stores, usage snapshots, accounts) are never read, and a file
 * whose mtime, size and inode match its `cache` entry is not read again.
 */
export async function readHookStatuses(dir = MONITOR_DIR, cache: HookCache = new Map()): Promise<Map<string, HookStatus>> {
  const map = new Map<string, HookStatus>();
  let files: string[];
  try {
    files = await fs.promises.readdir(dir);
  } catch {
    return map;
  }
  const names = files.filter((f) => f.endsWith(".json") && !isMonitorInfrastructureFile(f));
  const listed = new Set(names);
  for (const f of cache.keys()) if (!listed.has(f)) cache.delete(f);
  await Promise.all(
    names.map(async (f) => {
      const file = path.join(dir, f);
      try {
        const st = await fs.promises.stat(file);
        const hit = cache.get(f);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) return;
        const record = hookRecordOf(f, await fs.promises.readFile(file, "utf8"));
        cache.set(f, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, record });
      } catch {
        cache.delete(f); // gone or unreadable: read it again next time
      }
    }),
  );
  for (const f of names) {
    const record = cache.get(f)?.record;
    if (record) map.set(record.session_id, record);
  }
  return map;
}

/** The ~/.claude/settings.json keys that decide which effort a session sends. */
export interface EffortSettings {
  env?: string; // env.CLAUDE_CODE_EFFORT_LEVEL: beats every session's own /effort pick
  level?: string; // top-level effortLevel
  cap?: string; // top-level maxEffortLevel
  models?: Record<string, { effortLevel?: string; maxEffortLevel?: string }>; // modelSettings
}

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** Read the effort keys from ~/.claude/settings.json ({} when missing or broken). */
export function readEffortSettings(file = SETTINGS_FILE): EffortSettings {
  try {
    return parseEffortSettings(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** The effort keys in the text of a settings.json ({} when it is empty or broken). */
export function parseEffortSettings(text: string): EffortSettings {
  const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null;
    const env = v?.env as Record<string, unknown> | undefined;
    const models: NonNullable<EffortSettings["models"]> = {};
    const ms = v?.modelSettings;
    if (ms && typeof ms === "object" && !Array.isArray(ms)) {
      for (const [k, m] of Object.entries(ms as Record<string, unknown>)) {
        const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
        models[k] = { effortLevel: str(o.effortLevel), maxEffortLevel: str(o.maxEffortLevel) };
      }
    }
    return { env: str(env?.CLAUDE_CODE_EFFORT_LEVEL), level: str(v?.effortLevel), cap: str(v?.maxEffortLevel), models };
  } catch {
    return {};
  }
}

/**
 * The effort a session sends on its next request, in Claude Code's order: a
 * valid env.CLAUDE_CODE_EFFORT_LEVEL beats the session's own pick ("unset" or
 * "auto" sends none, shown as "auto"), then the transcript's last effort, then
 * modelSettings.<model>.effortLevel, then the top-level effortLevel. The
 * model's maxEffortLevel (else the top-level one) caps the result.
 */
export function effectiveEffort(
  s: EffortSettings,
  model: string | undefined,
  txEffort: string | undefined,
): string | undefined {
  const env = s.env?.toLowerCase();
  if (env === "unset" || env === "auto") return "auto";
  const per = model ? s.models?.[model.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "")] : undefined;
  const effort = (env && EFFORT_LEVELS.includes(env) ? env : undefined) ?? txEffort ?? per?.effortLevel ?? s.level;
  const cap = per?.maxEffortLevel ?? s.cap;
  if (!effort || !cap || !EFFORT_LEVELS.includes(cap)) return effort;
  return EFFORT_LEVELS.indexOf(effort) > EFFORT_LEVELS.indexOf(cap) ? cap : effort;
}

/** The rename that publishes a replaced file; injected so a test can make it fail. */
export interface ReplaceOps {
  rename(from: string, to: string): void;
}

/**
 * Replace a file that other programs own (the user's Claude settings) without
 * ever leaving it half-written: a unique temp file next to the symlink-resolved
 * target gets the content and the target's mode, is fsynced, then renamed over
 * the target, so a symlink stays a symlink to the updated file. On any failure
 * the old file is untouched, the temp file removed and the error rethrown.
 */
export function replaceFileAtomic(file: string, content: string, ops: ReplaceOps = { rename: fs.renameSync }): void {
  const target = fs.realpathSync(file);
  const mode = fs.statSync(target).mode & 0o777;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    ops.rename(tmp, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
}

/**
 * Write `effortLevel` into ~/.claude/settings.json, preserving every other
 * key, atomically (replaceFileAtomic). Returns false (and touches nothing) if
 * the file can't be read/parsed, isn't a JSON object or can't be replaced —
 * callers must abort rather than sweep a stale value into running sessions
 * when this fails.
 */
export function writeGlobalEffort(effort: string, file = SETTINGS_FILE, ops?: ReplaceOps): boolean {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    obj = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  try {
    replaceFileAtomic(file, JSON.stringify({ ...obj, effortLevel: effort }, null, 2) + "\n", ops);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Transcript tail parsing
// ---------------------------------------------------------------------------

interface Bytes {
  buf: Buffer;
  start: number; // the file offset of buf[0]
  ino: number;
}

/** The bytes from `startOf(size)` to the end of `file`, in one read; undefined when `startOf` gives undefined. */
export function readBytes(file: string, startOf: (size: number) => number | undefined): Bytes | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    const start = startOf(stat.size);
    if (start === undefined) return undefined;
    const buf = Buffer.alloc(stat.size - start);
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
    return { buf: buf.subarray(0, n), start, ino: stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function readTail(file: string, maxBytes: number): { text: string; partialFirst: boolean } {
  const { buf, start } = readBytes(file, (size) => Math.max(0, size - maxBytes))!;
  return { text: buf.toString("utf8"), partialFirst: start > 0 };
}

function toEpochSeconds(iso: unknown): number {
  if (typeof iso !== "string") return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : 0;
}

function extractText(obj: any): string {
  const content = obj?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block.text === "string") return block.text;
    }
  }
  return "";
}

/** Like extractText, but the LAST text block (the closing status line ends the message). */
function lastText(obj: any): string {
  const content = obj?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (let i = content.length - 1; i >= 0; i--) {
      const block = content[i];
      if (block && typeof block.text === "string") return block.text;
    }
  }
  return "";
}

/**
 * Trim + collapse whitespace on a title candidate, and reject machine-generated
 * blobs (task-notification / system-reminder XML-ish content that leaks into
 * hook.prompt or tx.lastPrompt on subagent turns) that would never match a real
 * VS Code tab label anyway.
 */
function cleanTitle(s: string | undefined): string | undefined {
  if (typeof s !== "string") return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  if (!t || t.startsWith("<")) return undefined;
  return t;
}

/** Which usage limit an error line names: the 5-hour one, the weekly one or one model's own ("Fable limit"). */
function namedLimit(text: string): { kind: LimitKind; label: string } | null {
  // Claude Code wrote "session limit" until 2026-12, "5-hour limit" since.
  if (/(?:hit|reached) your (?:session|5-hour) limit/i.test(text)) return { kind: "session", label: "session limit" };
  if (/(?:hit|reached) your weekly limit/i.test(text)) return { kind: "weekly", label: "weekly limit" };
  const model = text.match(/(?:hit|reached) your ([A-Z][a-z]+(?: [\d.]+)?) limit/); // capitalized: a model family, known or new
  return model ? { kind: "model", label: `${model[1]} limit` } : null;
}

export function classifyLimit(text: string, status?: number): LimitInfo | null {
  if (!text) return null;
  const named = namedLimit(text);
  if (named) {
    const m = text.match(/resets\s+([^()]+?)(?:\s*\(|$)/i);
    return { ...named, text, resetText: m ? m[1].trim() : undefined, status };
  }
  if (/temporarily limiting|rate limited|not your usage limit/i.test(text)) {
    return { kind: "rate", label: "rate limited", text, status };
  }
  return null;
}

const CLOSING_RE = /^[\s*_>`#-]*(✅|⏳|🟡)\uFE0F?\s*(.*?)[\s*_`]*$/u;
const CLOSING_KIND: Record<string, ClosingKind> = { "✅": "done", "⏳": "pending", "🟡": "blocked" };
const CLOSING_EMOJI: Record<ClosingKind, string> = { done: "✅", pending: "⏳", blocked: "🟡" };

/**
 * The house-rule closing status line (✅ done / ⏳ pending / 🟡 blocked) that
 * ends a final assistant message. Checks the last two non-empty lines, newest first.
 * Sessions surface it only with claudeSessionMonitor.closingStatusMarkers on (ResolveOpts.closingMarkers).
 */
export function parseClosingStatus(text: string): ClosingStatus | undefined {
  const lines = text.split("\n").filter((l) => l.trim()).slice(-2).reverse();
  for (const ln of lines) {
    const m = ln.match(CLOSING_RE);
    if (m) return { kind: CLOSING_KIND[m[1]], text: m[2].replace(/\s+/g, " ").trim().slice(0, 240) };
  }
  return undefined;
}

export function closingEmoji(kind: ClosingKind): string {
  return CLOSING_EMOJI[kind];
}

/** Classify one user/assistant transcript line. */
function classifyConvLine(obj: any): {
  kind: ConvKind;
  ctype: "user" | "assistant";
  limit?: LimitInfo;
  errText?: string;
} {
  if (obj.type === "assistant") {
    if (obj.isApiErrorMessage === true) {
      const text = extractText(obj);
      // Limits are specifically apiErrorStatus 429. A 529/500/etc. that happens
      // to contain "rate limited" in its text is NOT a usage/session limit.
      const limit =
        obj.apiErrorStatus === 429 ? (classifyLimit(text, obj.apiErrorStatus) ?? undefined) : undefined;
      return { kind: "api_error", ctype: "assistant", limit, errText: text };
    }
    const msg = obj.message || {};
    const sr = msg.stop_reason;
    if (sr === "end_turn" || sr === "stop_sequence") return { kind: "end_turn", ctype: "assistant" };
    if (sr === "tool_use") return { kind: "tool_use", ctype: "assistant" };
    if (Array.isArray(msg.content) && msg.content.some((b: any) => b?.type === "tool_use"))
      return { kind: "tool_use", ctype: "assistant" };
    return { kind: "assistant_other", ctype: "assistant" };
  }
  // user
  const content = obj?.message?.content;
  if (Array.isArray(content) && content.some((b: any) => b?.type === "tool_result"))
    return { kind: "tool_result", ctype: "user" };
  return { kind: "user_text", ctype: "user" };
}

const PROMPT_HOOK_SEC = 5; // the prompt hook writes its record 0.1 to 0.7 s after the line of that prompt (measured 2026-12-29)
const END_FLUSH_SEC = 10; // a process that ends mid-turn stamps its last transcript lines up to a few seconds after its SessionEnd hook
const NO_RESPONSE = "No response requested."; // Claude Code's own line when it reopens a session whose turn was cut
const ECHO_RE = /^\s*<(?:local-command-|command-name>|command-message>|command-args>|bash-input>|bash-stdout>|bash-stderr>)/;

/** A user line no turn answers: the echo of a local command (/model, /clear) or a ! shell command. A skill's prompt follows its echo as a line of its own. */
function isEcho(obj: any): boolean {
  return obj.type === "user" && ECHO_RE.test(extractText(obj));
}

/** Whether the turn is still open after this line; undefined when the line says nothing about it. */
function turnOpen(obj: any, kind: ConvKind): boolean | undefined {
  if (kind === "end_turn") return lastText(obj).trim() === NO_RESPONSE ? undefined : false;
  if (kind !== "user_text") return true;
  const text = extractText(obj);
  if (obj.isCompactSummary === true) return undefined;
  // Esc, or a window reload while a question was open: either way the next move is the user's.
  return !text.startsWith("[Request interrupted by user");
}

/** Whether the user typed this line; relay's is_human_prompt, so both agree on who wrote in a moved tab. */
function typedByUser(obj: any): boolean {
  if (obj.type !== "user" || obj.isMeta === true) return false;
  if (obj.origin?.kind) return obj.origin.kind === "human";
  const text = extractText(obj);
  return classifyConvLine(obj).kind === "user_text" && text.trim() !== "" && !text.startsWith("Another Claude session");
}

const MAX_TOOL_REFS = 40;
const MAX_REF_CHARS = 300;
const MAX_PLAN_REFS = 40; // plan names kept apart from toolRefs, so a session that has not touched its plan lately keeps it

/** The paths and the command a tool call names, for project tagging ("" when it names none). */
function toolRef(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  return ["file_path", "notebook_path", "path", "cwd", "command"]
    .map((k) => (typeof o[k] === "string" ? (o[k] as string).slice(0, MAX_REF_CHARS) : ""))
    .filter(Boolean)
    .join(" ");
}

/** The newest tool_use block of a transcript, and the calls of its reply that no tool_result answered yet. */
interface LastUse {
  id: unknown;
  name: unknown;
  reply: unknown; // message.id: parallel calls are one reply; a newer reply means the calls before it are over
  open: unknown[];
}

/**
 * Folds transcript lines, oldest first, into `info` (the caller's own object)
 * and returns the newest tool_use block. Folding the newest line a second time
 * right after the first changes nothing (parseAppended relies on it).
 */
function foldLines(info: TxInfo, lines: string[], lastUse: LastUse | undefined): LastUse | undefined {
  for (const ln of lines) {
    const s = ln.trim();
    if (!s) continue;
    let obj: any;
    try {
      obj = JSON.parse(s);
    } catch {
      continue;
    }
    const type = obj.type;
    const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
    if (type === "assistant") {
      for (const b of blocks) {
        if (b?.type !== "tool_use") continue;
        const reply = obj.message.id;
        const open = lastUse && lastUse.reply === reply ? lastUse.open.filter((id) => id !== b.id) : [];
        lastUse = { id: b.id, name: b.name, reply, open: [...open, b.id] };
        const ref = toolRef(b.input);
        if (ref) info.toolRefs = [...(info.toolRefs ?? []), ref].slice(-MAX_TOOL_REFS);
        const plans = planNames(b.input);
        if (plans.length) info.planRefs = [...(info.planRefs ?? []), ...plans].slice(-MAX_PLAN_REFS);
      }
    } else if (type === "user" && lastUse?.open.length) {
      const done = new Set(blocks.filter((b: any) => b?.type === "tool_result").map((b: any) => b.tool_use_id));
      lastUse = { ...lastUse, open: lastUse.open.filter((id) => !done.has(id)) };
    }

    if (type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      info.title = obj.aiTitle.trim();
      continue;
    }
    if (type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      info.customTitle = obj.customTitle.trim();
      continue;
    }
    if (type === "session-owner" && typeof obj.accountUuid === "string" && obj.accountUuid) {
      info.ownerId = obj.accountUuid;
      continue;
    }
    if (type === "last-prompt" && typeof obj.lastPrompt === "string" && obj.lastPrompt.trim()) {
      info.lastPrompt = obj.lastPrompt.trim();
      continue;
    }

    if (obj.cwd && !info.cwd) info.cwd = obj.cwd;
    // entrypoint is carried on user/assistant/system/attachment lines; read from any.
    if (obj.entrypoint && !info.entrypoint) info.entrypoint = obj.entrypoint;

    const ts = toEpochSeconds(obj.timestamp);
    if (ts <= 0) continue;
    if (ts > info.activityTs) info.activityTs = ts;

    if (type === "assistant" && typeof obj.message?.model === "string") {
      // Append-only transcript -> the last assistant line carries the current model.
      // Skip placeholder models like "<synthetic>": Claude Code stamps that on
      // locally-injected messages (API-error notices, "out of credits", etc.),
      // not real turns, so the badge should keep showing the last real model.
      const m = obj.message.model.trim();
      if (m && !m.startsWith("<")) {
        info.model = m;
        info.ownTs = ts;
        // Real turns also carry the session's effective effort (e.g. after /effort max).
        if (typeof obj.effort === "string" && obj.effort.trim()) info.effort = obj.effort.trim();
      }
    }

    if (typedByUser(obj)) info.ownTs = info.userTs = ts;

    // The Fleet hook wrote idle just before Claude appended the inbound prompt and this stop.
    // Only the system confirmation closes the turn. A user can type the same words.
    if (type === "system" && obj.subtype === "informational" && ts >= info.convTs &&
        obj.content === STOPPED_LINE) {
      info.convTs = ts;
      info.convKind = "end_turn";
      info.openTurn = false;
      delete info.convType;
      delete info.limit;
      delete info.closing;
      lastUse = undefined;
    }

    // queueTranscriptOnly: a message Claude Code only records (it reopened the session, or a usage limit stopped it); no turn starts on it.
    if (obj.queueTranscriptOnly === true) info.recordedTs = ts;
    if ((type === "user" || type === "assistant") && obj.queueTranscriptOnly !== true && !isEcho(obj)) {
      // Last writer wins, EXCEPT a same-second tie must not clear an api_error limit
      // (e.g. a user line written in the same second as a 429 would hide the limit).
      if (ts > info.convTs || (ts === info.convTs && info.convKind !== "api_error")) {
        info.convTs = ts;
        const c = classifyConvLine(obj);
        info.convKind = c.kind;
        info.convType = c.ctype;
        info.limit = c.kind === "api_error" ? c.limit : undefined;
        info.openTurn = turnOpen(obj, c.kind) ?? info.openTurn;
        // A thinking-only end_turn line has no text and keeps the marker its later
        // text line sets; any other newer user/assistant line clears it.
        const t = c.kind === "end_turn" ? lastText(obj) : "";
        if (t) info.closing = parseClosingStatus(t);
        else if (c.kind !== "end_turn") info.closing = undefined;
      }
    }
  }

  if (lastUse?.name === "AskUserQuestion" && lastUse.open.includes(lastUse.id)) info.askPending = true;
  else delete info.askPending;
  if (lastUse?.open.length) info.toolRunning = true;
  else delete info.toolRunning;
  return lastUse;
}

const MARK_BYTES = 64; // the bytes before a parse's end, compared on the next read to notice a rewrite

/** Where a parse stopped, so the next parse of the file reads only what was appended since (parseAppended). */
interface Tail {
  end: number; // byte offset just past the last complete line read
  ino: number; // another file under the same path is read again from its tail
  mark: string; // the MARK_BYTES before `end` (latin1): other bytes there mean the file was rewritten
  lastUse?: LastUse;
}

/** The Tail of each TxInfo parseTranscriptTail returned, for as long as the caller keeps that TxInfo (txCache). */
const tails = new WeakMap<TxInfo, Tail>();

interface Parsed {
  info: TxInfo;
  tail?: Tail;
}

/** The next read starts just past the last newline of `bytes`, or at the file start; undefined when neither is known. */
function tailOf(bytes: Bytes, lastUse: LastUse | undefined): Tail | undefined {
  const cut = bytes.buf.lastIndexOf(0x0a) + 1; // 0: no newline
  if (cut === 0 && bytes.start > 0) return undefined; // a window inside one long line
  return { end: bytes.start + cut, ino: bytes.ino, mark: bytes.buf.toString("latin1", Math.max(0, cut - MARK_BYTES), cut), lastUse };
}

/** Parse a single tail window of `maxBytes`. */
function parseWindow(file: string, stat: fs.Stats, maxBytes: number): Parsed {
  const info: TxInfo = {
    convTs: 0,
    convKind: "none",
    activityTs: 0,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
  };
  let bytes: Bytes;
  try {
    bytes = readBytes(file, (size) => Math.max(0, size - maxBytes))!;
  } catch {
    return { info };
  }
  const lines = bytes.buf.toString("utf8").split("\n");
  if (bytes.start > 0 && lines.length) lines.shift(); // drop incomplete leading line
  return { info, tail: tailOf(bytes, foldLines(info, lines, undefined)) };
}

/**
 * `prev` with the lines appended since `tail` folded in, reading only those
 * bytes and the mark before them. A partial last line stays after the new
 * end, so the next parse reads it again. undefined: read the tail again, since
 * the file shrank, is another file, was rewritten or grew by more than a window.
 */
function parseAppended(file: string, stat: fs.Stats, prev: TxInfo, tail: Tail): Parsed | undefined {
  let bytes: Bytes | undefined;
  try {
    bytes = readBytes(file, (size) => (size < tail.end || size - tail.end > MAX_TAIL ? undefined : tail.end - tail.mark.length));
  } catch {
    return undefined;
  }
  if (!bytes || bytes.ino !== tail.ino || bytes.buf.toString("latin1", 0, tail.mark.length) !== tail.mark) return undefined;
  const info: TxInfo = { ...prev, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
  const lastUse = foldLines(info, bytes.buf.toString("utf8", tail.mark.length).split("\n"), tail.lastUse);
  return { info, tail: tailOf(bytes, lastUse) };
}

const HEAD_SCAN_BYTES = 256 * 1024;

/**
 * The `ai-title` record is written once, early in the transcript. For a
 * transcript longer than the tail window, `parseWindow`'s tail read never
 * reaches it, so the title would otherwise be lost. Read just the FIRST
 * HEAD_SCAN_BYTES (a single fs read, no full-file parse) and keep the latest
 * `ai-title` line found there (mirrors parseWindow's "last one wins" rule).
 */
function readHeadTitle(file: string): string | undefined {
  let title: string | undefined;
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    const len = Math.min(HEAD_SCAN_BYTES, stat.size);
    if (len <= 0) return undefined;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    const lines = buf.toString("utf8").split("\n");
    if (len < stat.size) lines.pop(); // drop a possibly-incomplete trailing line
    for (const ln of lines) {
      const s = ln.trim();
      if (!s) continue;
      let obj: any;
      try {
        obj = JSON.parse(s);
      } catch {
        continue;
      }
      if (obj?.type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
        title = obj.aiTitle.trim();
      }
    }
  } catch {
    return title;
  } finally {
    fs.closeSync(fd);
  }
  return title;
}

/**
 * Parse the tail of a transcript file. `prev` lets the caller skip re-parsing
 * unchanged files (cache by mtime + size); when `prev` came from this function,
 * only the lines appended since are read (parseAppended). If a single line
 * larger than the tail window hides the newest conversational line, the window
 * is grown once. `known` is the file's stat when the caller has it already
 * (null: the file is missing).
 */
export function parseTranscriptTail(file: string, prev?: TxInfo, known?: fs.Stats | null): TxInfo {
  let stat: fs.Stats | null;
  try {
    stat = known === undefined ? fs.statSync(file) : known;
  } catch {
    stat = null;
  }
  if (!stat) return prev ?? { convTs: 0, convKind: "none", activityTs: 0, mtimeMs: 0, sizeBytes: 0 };
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.sizeBytes === stat.size) {
    return prev; // unchanged
  }

  const tail = prev ? tails.get(prev) : undefined;
  let parsed = prev && tail ? parseAppended(file, stat, prev, tail) : undefined;
  if (!parsed || (parsed.info.convKind === "none" && stat.size > MAX_TAIL)) {
    parsed = parseWindow(file, stat, MAX_TAIL);
    if (parsed.info.convKind === "none" && stat.size > MAX_TAIL) {
      // The newest conversational line was probably bigger than the window.
      parsed = parseWindow(file, stat, Math.min(stat.size, MAX_TAIL_GROW));
    }
    const info = parsed.info;
    if (!info.title) {
      // The tail window missed the (early) ai-title line. Carry the previously
      // known title forward, else pay for one cheap head read to recover it.
      if (prev?.title) info.title = prev.title;
      else if (stat.size > MAX_TAIL) info.title = readHeadTitle(file);
    }
    // Claude Code re-appends custom-title often; carry it over a window that missed it.
    if (!info.customTitle && prev?.customTitle) info.customTitle = prev.customTitle;
    if (!info.ownerId && prev?.ownerId) info.ownerId = prev.ownerId;
  }
  if (parsed.tail) tails.set(parsed.info, parsed.tail);
  return parsed.info;
}

/** The newest assistant entry of a transcript (lastAssistantStop). */
export interface AssistantStop {
  ts: number; // epoch seconds (0 when the entry has no timestamp)
  apiError: boolean; // isApiErrorMessage (classifyConvLine's api_error)
  status?: number; // its apiErrorStatus
}

function assistantStopIn(file: string, maxBytes: number): AssistantStop | undefined {
  let tail: { text: string; partialFirst: boolean };
  try {
    tail = readTail(file, maxBytes);
  } catch {
    return undefined;
  }
  const lines = tail.text.split("\n");
  if (tail.partialFirst && lines.length) lines.shift(); // drop incomplete leading line
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i].trim();
    if (!s) continue;
    let obj: any;
    try {
      obj = JSON.parse(s);
    } catch {
      continue;
    }
    if (obj?.type !== "assistant") continue;
    return {
      ts: toEpochSeconds(obj.timestamp),
      apiError: classifyConvLine(obj).kind === "api_error",
      status: typeof obj.apiErrorStatus === "number" ? obj.apiErrorStatus : undefined,
    };
  }
  return undefined;
}

/**
 * The newest assistant entry in a transcript's tail, whatever user, attachment or
 * system entries follow it (a task-notification, a queued prompt): parseWindow's
 * newest conversational line is then that user entry. The window grows once, like
 * parseTranscriptTail's, when a huge last line hides it. undefined: unreadable or
 * no assistant entry.
 */
export function lastAssistantStop(file: string): AssistantStop | undefined {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return undefined;
  }
  const hit = assistantStopIn(file, MAX_TAIL);
  if (hit || size <= MAX_TAIL) return hit;
  return assistantStopIn(file, Math.min(size, MAX_TAIL_GROW));
}

// ---------------------------------------------------------------------------
// State resolution
// ---------------------------------------------------------------------------

export interface ResolveOpts {
  now: number; // epoch seconds
  txPath?: string; // fallback transcript path (when no hook file)
  effort?: EffortSettings; // settings.json effort keys (see effectiveEffort)
  closingMarkers?: boolean; // surface the closing status line on "your turn" sessions (default off)
  moved?: ReadonlyMap<string, Move>; // readMoves
}

export interface Move {
  ts: number; // what was written in the session up to then went along
  handedOver: boolean; // the session gave its work away itself (relay), it was not stopped by a limit or a crash
}

/**
 * The sessions among `ids` whose work relay moved to a new tab, each with the time up to which what was written in it
 * went along: the move, or when relay passed a later message of the user on (`passed`). One that `continuity resume`
 * took back since (`.back`) is left out.
 */
export async function readMoves(ids: Iterable<string>, dir = path.join(HOME, ".claude", "state", "relay", "rescued")): Promise<Map<string, Move>> {
  const names = new Set(await fs.promises.readdir(dir).catch((): string[] => []));
  const moves = new Map<string, Move>();
  const read = async (id: string): Promise<void> => {
    try {
      const mark = JSON.parse(await fs.promises.readFile(path.join(dir, `${id}.json`), "utf8"));
      const back = names.has(`${id}.back`) ? (await fs.promises.stat(path.join(dir, `${id}.back`))).mtimeMs / 1000 : 0;
      if (back <= mark.ts) moves.set(id, { ts: Math.max(mark.ts, mark.passed ?? 0), handedOver: mark.kind === "relay" });
    } catch {
      // unreadable or malformed: nothing was moved
    }
  };
  await Promise.all([...ids].filter((id) => names.has(`${id}.json`)).map(read));
  return moves;
}

function resolve(
  sessionId: string,
  hook: HookStatus | undefined,
  tx: TxInfo | undefined,
  opts: ResolveOpts,
): SessionView {
  const now = opts.now;
  const hookTs = hook?.ts ?? 0;
  const convTs = tx?.convTs ?? 0;
  // Newest timestamped evidence: hook event, conversational line, any other
  // timestamped line. The file mtime is only a fallback for a transcript with
  // no timestamped line yet: Claude Code rewrites metadata lines (cost-state,
  // last-prompt, ...) in long-closed transcripts when it starts, so a fresh
  // mtime alone never proves activity.
  // Nor does a process that only ended or started again under an open tab (a window
  // reload, an account switch): nobody wrote anything. A compact runs inside a turn.
  const restarted = hook?.state !== "ended" && (hook?.event === "SessionEnd" || (hook?.event === "SessionStart" && hook.source !== "compact"));
  const written = Math.max(convTs, tx?.activityTs ?? 0);
  const stamped = restarted && written > 0 ? written : Math.max(hookTs, written);
  const lastActivity = stamped > 0 ? stamped : tx ? tx.mtimeMs / 1000 : 0;

  const tabName = cleanTitle(tx?.customTitle); // what its tab and other sessions call it
  const aiTitle = cleanTitle(tx?.title);
  const prompt = cleanTitle(hook?.prompt) || cleanTitle(tx?.lastPrompt);
  const title =
    tabName ||
    aiTitle ||
    prompt ||
    `session ${sessionId.slice(0, 8)}`;
  // Every cleaned candidate the title chain considered, deduped, so tab-label
  // matching (jumpToSession) isn't limited to whichever one won.
  const matchLabels = Array.from(
    new Set([tabName, aiTitle, cleanTitle(hook?.prompt), cleanTitle(tx?.lastPrompt), title].filter(
      (s): s is string => !!s,
    )),
  );
  const cwd = hook?.cwd || tx?.cwd;
  const cwdLabel = cwd ? path.basename(cwd) : undefined;
  const transcriptPath = hook?.transcript_path || opts.txPath;
  const entrypoint = tx?.entrypoint;
  const model = tx?.model;
  const effort = effectiveEffort(opts.effort ?? {}, model, tx?.effort);

  let bucket: Bucket = "unknown";
  let sub = "unknown";
  let resetText: string | undefined;
  let limitKind: LimitKind | undefined;
  let stale = false;

  // A session start or end while a turn is open: the process went away mid-turn (a window reload, a crash).
  const cut = tx?.openTurn === true && !tx.askPending && (hook?.event === "SessionStart" || hook?.event === "SessionEnd");

  // The prompt hook also runs for a message that is only recorded: the session stays as it was before.
  const recordedTs = tx?.recordedTs ?? 0;
  const noTurn = hook?.event === "UserPromptSubmit" && recordedTs >= convTs && Math.abs(hookTs - recordedTs) <= PROMPT_HOOK_SEC;

  const applyWorking = () => {
    bucket = "working";
    stale = now - lastActivity > (tx?.toolRunning ? TOOL_STALE_SECONDS : STALE_SECONDS);
    sub = stale ? "working (stalled?)" : "working";
  };

  // 1) "limited" wins only when the api-error is at least as new as the newest
  //    hook event (a resumed session writes a newer hook event and stays out).
  if (tx?.limit && (convTs >= hookTs || noTurn)) {
    bucket = "limited";
    sub = tx.limit.label;
    resetText = tx.limit.resetText;
    limitKind = tx.limit.kind;
  }

  // 2) hook is the newest signal -> trust its state.
  if (bucket === "unknown" && hook && !noTurn && hookTs + (hook.event === "SessionEnd" ? END_FLUSH_SEC : 0) >= convTs) {
    switch (hook.state) {
      case "working":
        applyWorking();
        break;
      case "waiting":
        bucket = "attention";
        sub = "waiting for you";
        break;
      case "idle":
        if (cut && hook.source === "compact") applyWorking(); // auto-compact restarts the session inside a turn
        else {
          bucket = "attention";
          sub = cut ? INTERRUPTED : "your turn";
        }
        break;
      case "ended":
        bucket = "ended";
        sub = "ended";
        break;
      default:
        break;
    }
  }

  // 3) derive from the newest conversational line.
  if (bucket === "unknown") {
    switch (tx?.convKind) {
      case "user_text":
        if (tx.openTurn !== false) applyWorking();
        else {
          bucket = "attention"; // stopped with Esc: no hook runs, so the record still says "working"
          sub = "your turn";
        }
        break;
      case "tool_use":
      case "tool_result":
      case "assistant_other":
        applyWorking();
        break;
      case "end_turn":
        bucket = "attention";
        sub = tx.openTurn && !tx.askPending ? INTERRUPTED : "your turn"; // open: the line is NO_RESPONSE
        break;
      case "api_error":
        bucket = "attention";
        sub = "API error";
        break;
      default:
        if (hook?.state === "ended") {
          bucket = "ended";
          sub = "ended";
        }
        break;
    }
  }

  // Whatever stopped it (a limit, a reload in the middle of a turn), a session whose work goes on in another tab waits for
  // nothing. What other sessions and timers still send to it changes nothing; its own reply or the user's prompt does.
  // One that handed its work over still answers such messages: there only the user's prompt or an open question counts.
  const move = opts.moved?.get(sessionId);
  const since = move?.handedOver && !tx?.askPending ? tx?.userTs : tx?.ownTs;
  if (bucket !== "ended" && bucket !== "unknown" && move && move.ts >= (since ?? 0)) {
    bucket = "attention";
    sub = MOVED;
    resetText = limitKind = undefined;
    stale = false;
  }

  const closing = opts.closingMarkers && bucket === "attention" && sub === "your turn" ? tx?.closing : undefined;
  const closingTiming = closing?.kind === "pending" ? pendingTiming(closing.text, convTs, now) : undefined;
  // Only once the continuity daemon had time to take it over: a window reload ends the process of every ⏳ session at once.
  const waitLost = !!closingTiming && restarted && hookTs + END_FLUSH_SEC >= convTs && now - hookTs > WATCH_FRESH_SEC;
  const ageStr = lastActivity ? humanizeAge(now - lastActivity) : "";
  const parts: string[] = [];
  if (resetText) parts.push(`reset ${formatReset(resetText, now)}`);
  if (ageStr) parts.push(ageStr);
  if (cwdLabel) parts.push(cwdLabel);
  const detail = parts.join(" · ");

  const tipLines = [
    title,
    tabName && aiTitle && aiTitle !== tabName ? `about: ${aiTitle}` : "",
    tabName && prompt ? `last prompt: ${prompt.slice(0, 200)}` : "",
    "provider: Claude",
    `status: ${sub}`,
    sub === INTERRUPTED ? "its process ended in the middle of a turn (for example a window reload); it goes on once its tab is open" : "",
    closing ? `closing: ${closingEmoji(closing.kind)} ${closing.text}` : "",
    closingTiming ? timingNote(closingTiming) : "",
    model ? `model: ${model}` : "",
    effort ? `effort: ${effort}` : "",
    cwd ? `cwd: ${cwd}` : "",
    entrypoint ? `source: ${entrypoint}` : "",
    hook?.permission_mode ? `mode: ${hook.permission_mode}` : "",
    hook?.message ? `notification: ${hook.message}` : "",
    resetText ? `limit reset: ${formatReset(resetText, now)}` : "",
    lastActivity ? `last activity: ${ageStr} ago` : "",
    `id: ${sessionId}`,
  ].filter(Boolean);

  return {
    key: sessionKey("claude", sessionId),
    provider: "claude",
    sessionId,
    title,
    bucket,
    sub,
    detail,
    tooltip: tipLines.join("\n"),
    capabilities: defaultCapabilities("claude", {
      transcript: !!transcriptPath,
      kill: typeof hook?.pid === "number",
    }),
    cwd,
    cwdLabel,
    transcriptPath,
    lastActivityMs: lastActivity * 1000,
    resetText,
    ...(limitKind ? { limitKind } : {}),
    permissionMode: hook?.permission_mode,
    notifMessage: hook?.message,
    entrypoint,
    pid: hook?.pid,
    stale,
    closing,
    closingTiming,
    ...(waitLost ? { waitLost } : {}),
    model,
    effort,
    toolRefs: tx?.toolRefs,
    planRefs: tx?.planRefs,
    lastPrompt: prompt,
    matchLabels,
    ...(aiTitle ? { aiTitle } : {}),
    ...(tx?.ownerId ? { ownerId: tx.ownerId } : {}),
    ...(tx?.askPending ? { askPending: true } : {}),
    ...(hook?.event === "Notification" && hookTs >= convTs && hook.notif_type ? { notifType: hook.notif_type } : {}),
  };
}

export function humanizeAge(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET_DAY_RE = new RegExp(`\\b(${MONTHS.join("|")})[a-z]*\\s+(\\d{1,2})\\b(?:,?\\s+(\\d{4})\\b)?`, "i");

/**
 * Parse a limit reset time to epoch sec. A clock ("1:50pm" / "1pm" / "13:50") is its next occurrence
 * after `nowSec`; a dated one ("Dec 23 at 7am", "Jan 2, 2027, 7am") is that day, passed or not, in
 * the named year or else the one that puts it closest to `nowSec`.
 */
export function parseResetToEpoch(resetText: string, nowSec: number): number | undefined {
  const m = resetText.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i) ?? resetText.match(/(\d{1,2})()\s*(am|pm)\b/i);
  if (!m) return undefined;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2] || "0", 10);
  const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return undefined;
  const now = new Date(nowSec * 1000);
  const dated = resetText.match(RESET_DAY_RE);
  if (dated) {
    const day = parseInt(dated[2], 10);
    if (day < 1 || day > 31) return undefined;
    const inYear = (y: number) => new Date(y, MONTHS.indexOf(dated[1].toLowerCase()), day, h, min).getTime() / 1000;
    if (dated[3]) return inYear(parseInt(dated[3], 10));
    const years = [-1, 0, 1].map((dy) => inYear(now.getFullYear() + dy));
    return years.reduce((a, b) => (Math.abs(b - nowSec) < Math.abs(a - nowSec) ? b : a));
  }
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0);
  let t = d.getTime() / 1000;
  if (t < nowSec - 60) t += 24 * 3600; // already passed -> assume next day
  return t;
}

/** "1:50pm (12m left)" style live countdown; falls back to the raw text. */
export function formatReset(resetText: string, nowSec: number): string {
  const t = parseResetToEpoch(resetText, nowSec);
  if (!t) return resetText;
  const remain = t - nowSec;
  if (remain <= 0) return `${resetText} (now)`;
  return `${resetText} (${humanizeAge(remain)} left)`;
}

// ---------------------------------------------------------------------------
// Recent transcript discovery (bootstrap + ongoing)
// ---------------------------------------------------------------------------

export interface RecentTranscript {
  sessionId: string;
  path: string;
  mtimeMs: number;
}

function dirExcluded(name: string): boolean {
  return EXCLUDED_DIR_HINTS.some((h) => name.includes(h));
}

/** Claude Code encodes a cwd as the project dir name (slashes/dots -> dashes). */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[/.]/g, "-");
}

/**
 * Scan ~/.claude/projects for transcripts modified within `maxAgeMs`, with
 * fs.promises, one project dir at a time. Skips claude-mem/observer dirs.
 * Stat-only; cheap at ~30s cadence.
 */
export async function findRecentTranscripts(
  maxAgeMs: number,
  limit: number,
  now: number,
  onlyCwd?: string,
  projectsRoot = PROJECTS_DIR,
): Promise<RecentTranscript[]> {
  const out: RecentTranscript[] = [];
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  const cutoff = now - maxAgeMs / 1000;
  const wantDir = onlyCwd ? encodeProjectDir(onlyCwd) : undefined;
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    if (dirExcluded(d.name)) continue;
    if (wantDir && d.name !== wantDir) continue;
    const dirPath = path.join(projectsRoot, d.name);
    let files: string[];
    try {
      files = await fs.promises.readdir(dirPath);
    } catch {
      continue;
    }
    const stats = await Promise.all(
      files.filter((f) => f.endsWith(".jsonl")).map(async (f) => ({ f, st: await fs.promises.stat(path.join(dirPath, f)).catch(() => null) })),
    );
    for (const { f, st } of stats) {
      if (st && st.mtimeMs / 1000 >= cutoff) {
        out.push({ sessionId: f.replace(/\.jsonl$/, ""), path: path.join(dirPath, f), mtimeMs: st.mtimeMs });
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Top-level collection
// ---------------------------------------------------------------------------

export interface CollectOpts {
  now: number; // epoch seconds
  extraTranscripts?: RecentTranscript[];
  txCache?: Map<string, TxInfo>;
  hideEndedOlderThanSec?: number;
  maxAgeSec?: number;
  allowedEntrypoints?: string[]; // default DEFAULT_ENTRYPOINTS; [] = allow all
  workspaceCwd?: string; // when set, only sessions under this cwd
  hookStatuses: Map<string, HookStatus>; // readHookStatuses()
  readTx?: (txPath: string, prev?: TxInfo) => TxInfo; // default parseTranscriptTail
  exists?: (p: string) => boolean; // default fs.existsSync
  showEnded?: boolean; // default false: closed/ended sessions are hidden entirely
  effortSettings?: EffortSettings; // injectable for tests; default readEffortSettings()
  closingMarkers?: boolean; // default false: no closing status line (claudeSessionMonitor.closingStatusMarkers)
  moved?: ReadonlyMap<string, Move>; // ResolveOpts.moved
  phantomGraceSec?: number; // default 600
  pidAlive?: (pid?: number) => boolean | undefined; // injectable for tests
  running?: () => ReadonlySet<string> | undefined; // the sessions with a running process, by Claude Code's own records (wakeTabs.ts runningSessions); asked once, for sessions whose hook record is missing or knows no process; undefined: not known
  resumePids?: Map<string, number>; // session id -> pid of the live terminal this window resumed it in
  hasOpenTab?: (labels: string[], sessionId: string) => boolean; // the session has a Claude Code tab in this window, by its recorded id or one of these titles; each tab answers for one session
  runs?: (labels: string[], sessionId: string) => void; // called before any hasOpenTab, for each session with a live process: its own tab answers for no other
  openElsewhere?: ReadonlySet<string>; // ended sessions whose tab another window has (health.ts openTabs): listed as open, with `here`
  remote?: ReadonlyMap<string, RemoteSession>; // the sessions that live on another Mac (remoteTabs.ts)
  hostedSessions?: ReadonlySet<string>; // session ids the Cockpit panel holds (providers/cockpit.ts): shown whatever their entrypoint, never "ended" while held
  onError?: (sessionId: string, error: unknown) => void; // a candidate that throws is dropped and reported here; the others still show
}

/** true: alive, false: dead, undefined: unknown (no/invalid pid). */
export function pidAlive(pid?: number): boolean | undefined {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return undefined;
  }
}

/**
 * A hook record whose transcript never appeared and whose tab is gone: the
 * burst of SessionStart/SessionEnd records an account switch leaves behind.
 * A brand-new tab (pid alive, no prompt yet, within the grace period) is kept.
 */
export function isPhantom(
  hook: HookStatus,
  now: number,
  opts: { graceSec?: number; alive?: (pid?: number) => boolean | undefined; exists?: (p: string) => boolean } = {},
): boolean {
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
  if (hook.transcript_path && exists(hook.transcript_path)) return false;
  const alive = opts.alive ?? pidAlive;
  const graceSec = opts.graceSec ?? 600;
  return hook.state === "ended" || alive(hook.pid) === false || now - hook.ts > graceSec;
}

/**
 * A session that has only just started (a fresh `startup`) and has no
 * transcript yet is shown once its process has run for a minute. The Claude
 * Code extension starts short-lived CLI processes when it re-reads the account
 * (one per open tab after an account switch); they run the session hooks and
 * exit within seconds without a prompt. A real tab without a prompt yet shows
 * up after that minute. Display only: cleanup keeps such records (isPhantom).
 */
export function isUnsettledStart(
  hook: HookStatus,
  now: number,
  opts: { minAgeSec?: number; alive?: (pid?: number) => boolean | undefined } = {},
): boolean {
  if (hook.event !== "SessionStart" || hook.source !== "startup") return false;
  const alive = opts.alive ?? pidAlive;
  return alive(hook.pid) !== true || now - hook.ts < (opts.minAgeSec ?? 60);
}

function entrypointAllowed(ep: string | undefined, allowed: string[]): boolean {
  if (allowed.length === 0) return true; // explicit "allow all"
  if (!ep) return true; // unknown -> show (benefit of the doubt)
  return allowed.includes(ep);
}

const COPY_LAG_SEC = 15; // the record tells of the end of a turn before the copied transcript does

/**
 * What the record of a tab whose session runs on another Mac says, as the hook record that is missing here. The record is
 * kept current, so no transcript line is newer; but an error that ended the last turn (a limit) says more than "idle".
 */
function tabStatus(sessionId: string, tab: NonNullable<RemoteSession["tab"]>, tx: TxInfo | undefined, now: number): HookStatus | undefined {
  const convTs = tx?.convTs ?? 0;
  const since = (tab.statusMs ?? 0) / 1000;
  if (tab.status === "idle") {
    const cut = tx?.openTurn === true && now - since > COPY_LAG_SEC; // its process ended in the middle of the turn and started again
    return { session_id: sessionId, state: "idle", ...(cut ? { event: "SessionStart" } : {}), ts: tx?.convKind === "api_error" ? 0 : convTs || since };
  }
  if (tab.status !== "busy" && tab.status !== "waiting") return undefined;
  return { session_id: sessionId, state: tab.status === "busy" ? "working" : "waiting", ts: Math.max(since, convTs) };
}

/** A session that lives on another Mac: no process here is its own, and nothing but its tab may start it here. */
function livingOn(mac: string, v: SessionView): SessionView {
  return { ...v, runsOn: mac, pid: undefined, capabilities: { ...v.capabilities, resume: false, kill: false } };
}

/** Each session to show, with the transcript its hook record names, else the one the recent scan found. */
export function sessionCandidates(hooks: Map<string, HookStatus>, extra: RecentTranscript[] = []): Map<string, string | undefined> {
  const candidates = new Map<string, string | undefined>();
  for (const [sid, h] of hooks) candidates.set(sid, h.transcript_path);
  for (const rt of extra) {
    if (!candidates.has(rt.sessionId) || !candidates.get(rt.sessionId))
      candidates.set(rt.sessionId, rt.path);
  }
  return candidates;
}

export function collectSessions(opts: CollectOpts): SessionView[] {
  const now = opts.now;
  const hooks = opts.hookStatuses;
  const txCache = opts.txCache ?? new Map<string, TxInfo>();
  const allowed = opts.allowedEntrypoints ?? DEFAULT_ENTRYPOINTS;
  const effort = opts.effortSettings ?? readEffortSettings();
  const readTx = opts.readTx ?? parseTranscriptTail;
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p));

  const candidates = sessionCandidates(hooks, opts.extraTranscripts);
  // The cache keeps only the transcripts named now: one whose hook record went or that left the recent scan is forgotten.
  const named = new Set(candidates.values());
  for (const txPath of txCache.keys()) if (!named.has(txPath)) txCache.delete(txPath);

  const maxAge = opts.maxAgeSec ?? 6 * 3600;
  const hideEnded = opts.hideEndedOlderThanSec ?? 30 * 60;
  const showEnded = opts.showEnded ?? false;
  const wsCwd = opts.workspaceCwd;
  const listed = (v: SessionView): boolean => {
    if (wsCwd && v.cwd !== wsCwd) return false;
    if (v.bucket === "ended" && !showEnded) return false; // closed sessions hidden by default
    const ageSec = v.lastActivityMs ? now - v.lastActivityMs / 1000 : Infinity;
    if (v.bucket === "ended" && ageSec > hideEnded) return false;
    return ageSec <= maxAge;
  };

  const alive = opts.pidAlive ?? pidAlive;
  let live: { ids?: ReadonlySet<string> } | undefined;
  const hasNoProcess = (sid: string): boolean => (live ??= { ids: opts.running?.() }).ids?.has(sid) === false;
  const views: SessionView[] = [];
  const ended: { view: SessionView; open: SessionView; hosted: boolean }[] = []; // as closed and as under an open tab
  for (const [sid, txPath] of candidates) {
    try {
      let tx: TxInfo | undefined;
      if (txPath) {
        const prev = txCache.get(txPath);
        tx = readTx(txPath, prev);
        txCache.set(txPath, tx);
      }
      const remote = opts.remote?.get(sid);
      const hook = remote?.tab ? tabStatus(sid, remote.tab, tx, now) : hooks.get(sid);
      // A conversation nobody wrote in yet (a new tab, one after /clear) counts as one without a transcript, from when it was opened: its process may start again.
      const blank = tx?.convKind === "none" && tx.sizeBytes <= MAX_TAIL && (hook?.event === "SessionStart" || hook?.event === "SessionEnd" || remote?.tab?.status === "idle");
      const hasTranscript = !!(txPath && exists(txPath));
      // A session this window started in a terminal (a remote new session waiting for
      // its first prompt) is no probe and no phantom while that terminal's process runs.
      const resumedPid = opts.resumePids?.get(sid);
      const ownRunning = resumedPid !== undefined && alive(resumedPid) === true;

      // Drop phantom hook records (account-switch tab bursts that never got a transcript).
      const opened = hook && blank && tx?.activityTs ? { ...hook, ts: tx.activityTs } : hook;
      if (opened && (blank || !hasTranscript) && !ownRunning && isPhantom(opened, now, { graceSec: opts.phantomGraceSec, alive: opts.pidAlive, exists: () => false }))
        continue;
      // Hold back a just-started session without a transcript (see isUnsettledStart).
      if (hook && !hasTranscript && !ownRunning && isUnsettledStart(hook, now, { alive: opts.pidAlive })) continue;

      // Filter out observer / SDK-subagent sessions; a session the Cockpit panel holds runs through the SDK too.
      const hosted = opts.hostedSessions?.has(sid) === true;
      if (!hosted && !entrypointAllowed(tx?.entrypoint, allowed)) continue;
      const cwd = hook?.cwd || tx?.cwd;
      if (cwd && dirExcluded(cwd)) continue;

      // A session this window resumed in a terminal runs there even when its hook
      // record has no pid and still says "ended" (no hook event since the resume).
      // A process that was killed wrote no SessionEnd: its record still says "working" or "idle".
      // One that ran without the hooks (other settings, hooks not installed) has no record at all, or one that ended before
      // it started again and wrote on; and a hook on a busy computer may not find the pid. Then Claude Code's own records tell.
      // The record of one that lives on another Mac and has no tab running here is from before it went there.
      const left = remote && !remote.tab && alive(hook?.pid) !== true && hasNoProcess(sid);
      const over = hook?.state === "ended" && hook.ts + END_FLUSH_SEC >= (tx?.convTs ?? 0);
      const gone = (): boolean => (hook?.state === "ended" || hook?.pid === undefined ? hasNoProcess(sid) : alive(hook.pid) === false);
      const killed = !ownRunning && (left || (!over && !remote?.tab && gone()));
      const status =
        hook && hook.pid === undefined && resumedPid
          ? { ...hook, pid: resumedPid, state: hook.state === "ended" ? "idle" : hook.state }
          : killed
            ? { ...(left ? undefined : hook), session_id: sid, pid: undefined, reason: undefined, state: "ended", event: "SessionEnd", ts: Math.max(hook?.ts ?? 0, (tx?.convTs ?? 0) + 1) }
            : hook;
      const resolveOpts = { now, txPath, effort, closingMarkers: opts.closingMarkers, moved: opts.moved };
      const viewOf = (s: HookStatus | undefined): SessionView => (remote ? livingOn(remote.mac, resolve(sid, s, tx, resolveOpts)) : resolve(sid, s, tx, resolveOpts));
      const view = viewOf(status);
      // A window reload ends every tab's process (SessionEnd) and Claude Code starts it again only
      // when the tab is shown: while its tab is open the session is not closed but the user's turn, or
      // interrupted when the reload cut a turn.
      // The same holds while the Cockpit panel holds it (its CLI asleep or ended, the next message starts it).
      // A /clear end (reason "clear") is over: the same tab and process go on as a new session id.
      if (status && view.bucket === "ended" && status.state === "ended" && status.reason !== "clear") {
        ended.push({ view, open: viewOf({ ...status, state: "idle" }), hosted });
        continue;
      }
      if (remote?.tab || alive(status?.pid) === true) opts.runs?.(view.matchLabels, sid);
      views.push(view);
    } catch (error) {
      opts.onError?.(sid, error); // a malformed record or transcript drops only its own session
    }
  }
  // A tab is found by its title, and closed sessions can have the title of an open one: the newest gets the tab.
  ended.sort((a, b) => b.open.lastActivityMs - a.open.lastActivityMs);
  for (const { view, open, hosted } of ended) {
    const sid = view.sessionId;
    try {
      if (hosted || opts.hasOpenTab?.(view.matchLabels, sid)) views.push(open);
      else if (opts.openElsewhere?.has(sid)) views.push({ ...open, here: listed(view) ? view : null });
      else views.push(view);
    } catch (error) {
      opts.onError?.(sid, error);
    }
  }

  const filtered = views.filter(listed);

  filtered.sort((a, b) => {
    const bd = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
    if (bd !== 0) return bd;
    return b.lastActivityMs - a.lastActivityMs;
  });

  return filtered;
}

export interface BucketCounts {
  limited: number;
  attention: number;
  working: number;
  ended: number;
  unknown: number;
}

export function countBuckets(views: SessionView[]): BucketCounts {
  const c: BucketCounts = { limited: 0, attention: 0, working: 0, ended: 0, unknown: 0 };
  for (const v of views) c[v.bucket]++;
  return c;
}

function isMonitorInfrastructureFile(file: string): boolean {
  return (
    file === "accounts.json" ||
    file === "limits.json" ||
    file === "statusline-last-raw.json" ||
    file === "token-offsets.json" ||
    file === "token-buckets.json" ||
    file.startsWith("official-usage")
  );
}

/** Delete monitor json files older than maxAgeMs (keeps the dir tidy). */
export function cleanupMonitorFiles(maxAgeMs: number, now: number, dir = MONITOR_DIR): number {
  let removed = 0;
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    // Infrastructure files are state, not per-session status — age never
    // invalidates them (accounts.json in particular may legitimately sit
    // untouched for days between account switches).
    if (isMonitorInfrastructureFile(f)) continue;
    const full = path.join(dir, f);
    try {
      const st = fs.statSync(full);
      if (now * 1000 - st.mtimeMs > maxAgeMs) {
        fs.unlinkSync(full);
        removed++;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

/**
 * Delete only status files for sessions that have ENDED, or that are stale
 * beyond `staleMs`. Live working/waiting sessions are kept (their only
 * "waiting"/Notification signal must survive a manual cleanup).
 */
export function cleanupEndedMonitorFiles(now: number, staleMs = 12 * 3600 * 1000, dir = MONITOR_DIR): number {
  let removed = 0;
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    if (isMonitorInfrastructureFile(f)) continue;
    const full = path.join(dir, f);
    try {
      const st = fs.statSync(full);
      let ended = false;
      try {
        const obj = JSON.parse(fs.readFileSync(full, "utf8")) as HookStatus;
        ended = obj.state === "ended" || isPhantom(obj, now);
      } catch {
        ended = true; // unreadable -> safe to drop
      }
      if (ended || now * 1000 - st.mtimeMs > staleMs) {
        fs.unlinkSync(full);
        removed++;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Rate-limit budget (written by statusline.sh from Claude Code's rate_limits)
// ---------------------------------------------------------------------------

export const LIMITS_FILE = path.join(MONITOR_DIR, "limits.json");
export const LIMITS_HISTORY = path.join(MONITOR_DIR, "limits-history.jsonl");

/** Raw shape written by statusline.sh. Utilization may be 0-1 or 0-100. */
export interface RawLimits {
  fh?: number | null;
  fh_reset?: number | string | null;
  sd?: number | null;
  sd_reset?: number | string | null;
  sds?: number | null;
  sds_reset?: number | string | null;
  model?: string;
  ts?: number;
  src?: string; // "ext" = written by the extension (percent scale, never 0-1)
  acct?: string; // account id the point belongs to (absent on legacy/statusline points)
}

export function readLimits(file = LIMITS_FILE): RawLimits | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as RawLimits) : undefined;
  } catch {
    return undefined;
  }
}

let historyMemo: { file: string; mtimeMs: number; size: number; points: RawLimits[] } | undefined;

/** The newest `maxPoints` points of the history's last 256 KB, parsed again only when its mtime or size changed. */
export function readLimitsHistory(maxPoints = 240, file = LIMITS_HISTORY): RawLimits[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return [];
  }
  const memo = historyMemo;
  if (memo && memo.file === file && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.points.slice(-maxPoints);
  let text = "";
  let partialFirst = false;
  try {
    const r = readTail(file, 256 * 1024);
    text = r.text;
    partialFirst = r.partialFirst;
  } catch {
    return [];
  }
  const lines = text.split("\n");
  if (partialFirst && lines.length) lines.shift();
  const out: RawLimits[] = [];
  for (const ln of lines) {
    const s = ln.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s) as RawLimits);
    } catch {
      // ignore
    }
  }
  historyMemo = { file, mtimeMs: st.mtimeMs, size: st.size, points: out };
  return out.slice(-maxPoints);
}

/**
 * Append one usage sample to the history series. Throttled via file mtime so
 * the extension's 10s poll and a terminal statusline (also <=1/min) do not
 * flood the file or double-write the same minute.
 */
export function appendLimitsHistory(point: RawLimits, file = LIMITS_HISTORY, minGapSec = 55): void {
  try {
    let lastMs = 0;
    try {
      lastMs = fs.statSync(file).mtimeMs;
    } catch {
      /* first write */
    }
    if (minGapSec > 0 && Date.now() - lastMs < minGapSec * 1000) return;
    fs.appendFileSync(file, JSON.stringify(point) + "\n");
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Official usage snapshot — shared across ALL VS Code windows so only one
// window actually polls the API (single-flight) and everyone shows the same
// last-known gauges. Also carries the 429 backoff state all windows honor.
// ---------------------------------------------------------------------------

export const OFFICIAL_USAGE_FILE = path.join(MONITOR_DIR, "official-usage.json");

export interface OfficialSnapshotGauge {
  key: string;
  label: string;
  pct: number;
  resetMs: number | null;
}

export interface OfficialSnapshot {
  gauges: OfficialSnapshotGauge[];
  ts: number; // epoch sec of last SUCCESSFUL fetch (0 = never)
  attemptTs?: number; // epoch sec of last attempt by any window (single-flight)
  backoffUntil?: number; // epoch sec all windows wait until after a 429
  backoffSec?: number; // last backoff length (usageBackoff.ts), shared with other windows
  streak429?: number; // 429s in a row since the last success (the backoff doubles per repeat)
  tokenStale?: boolean; // stored token rejected/expired — gauges are last-known only
  rejectStreak?: number; // token rejections (401/403) in a row since the last success
  rejectedFp?: string; // tokenFingerprint of the rejected token: another token is tried at once
  acct?: string; // account UUID the gauges were fetched for (absent in files written before 2.21.0)
}

export function readOfficialSnapshot(file = OFFICIAL_USAGE_FILE): OfficialSnapshot | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    if (v && typeof v === "object" && Array.isArray(v.gauges) && typeof v.ts === "number") {
      return v as OfficialSnapshot;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export function writeOfficialSnapshot(snap: OfficialSnapshot, file = OFFICIAL_USAGE_FILE): void {
  try {
    atomicWrite(file, JSON.stringify(snap));
  } catch {
    /* ignore */
  }
}

/** Per-account official-usage snapshot path (the active account also mirrors to the legacy file). */
export function officialUsageFileFor(accountId: string): string {
  const safe = accountId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 16) || "default";
  return path.join(MONITOR_DIR, `official-usage-${safe}.json`);
}

// ---------------------------------------------------------------------------
// Account registry — every Claude account seen as the active login on this
// machine, so the UI can show usage for each account of a user who switches
// logins. Identity + freshness metadata only; tokens live in VS Code
// SecretStorage (OS keychain), never in this file.
// ---------------------------------------------------------------------------

export const ACCOUNTS_FILE = path.join(MONITOR_DIR, "accounts.json");

export interface AccountInfo {
  id: string; // Anthropic account UUID ("default" when identity is unknown)
  email: string;
  lastSeenTs: number; // epoch sec this account was last seen as the active login
  tokenExpiresAt?: number; // epoch ms the stored access token expires (from the keychain payload)
  tier?: string; // keychain rateLimitTier / subscriptionType seen while this was the active login
  needsLogin?: boolean; // stored refresh token rejected (invalid_grant): no background refresh until captured again
  needsLoginFp?: string; // short sha256 fingerprint of that rejected refresh token (never the token itself)
}

export interface AccountsFile {
  v: 1;
  accounts: AccountInfo[];
  activeId?: string;
}

export function readAccountsFile(file = ACCOUNTS_FILE): AccountsFile {
  const raw = readJson<Record<string, unknown>>(file, {});
  const accounts = Array.isArray(raw.accounts)
    ? (raw.accounts as AccountInfo[]).filter(
        (a) => !!a && typeof a.id === "string" && typeof a.email === "string" && typeof a.lastSeenTs === "number",
      )
    : [];
  return { v: 1, accounts, activeId: typeof raw.activeId === "string" ? raw.activeId : undefined };
}

/** Pure upsert: a NEW AccountsFile with `acct` recorded as the active login, newest first (clears needsLogin). */
export function upsertActiveAccount(
  f: AccountsFile,
  acct: { id: string; email: string; tokenExpiresAt?: number; tier?: string },
  nowSec: number,
): AccountsFile {
  const prev = f.accounts.find((a) => a.id === acct.id);
  const entry: AccountInfo = {
    id: acct.id,
    email: acct.email,
    lastSeenTs: nowSec,
    tokenExpiresAt: acct.tokenExpiresAt ?? prev?.tokenExpiresAt,
    // A bare "team" (keychain only) never overwrites a known seat tier ("team_tier_1").
    tier: acct.tier && !prev?.tier?.startsWith(`${acct.tier}_`) ? acct.tier : prev?.tier ?? acct.tier,
  };
  const rest = f.accounts.filter((a) => a.id !== acct.id);
  return { v: 1, accounts: [entry, ...rest].sort((a, b) => b.lastSeenTs - a.lastSeenTs), activeId: acct.id };
}

export function writeAccountsFile(f: AccountsFile, file = ACCOUNTS_FILE): void {
  try {
    atomicWrite(file, JSON.stringify(f));
  } catch {
    /* ignore */
  }
}

export function pruneLimitsHistory(maxLines = 3000): void {
  try {
    const lines = fs.readFileSync(LIMITS_HISTORY, "utf8").split("\n").filter((l) => l.trim());
    if (lines.length > maxLines) {
      atomicWrite(LIMITS_HISTORY, lines.slice(-maxLines).join("\n") + "\n");
    }
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Token usage windows (rolling 5h / 7d) from transcripts.
//
// Real proxy for "how hard am I using Claude" since the official 5h/7d limit %
// is not exposed to extensions in the VS Code app. Sums message.usage tokens
// into hourly buckets. Incremental: each transcript's byte offset is persisted
// so only newly appended bytes are read after the first (bounded) backfill.
// ---------------------------------------------------------------------------

export const TOKEN_OFFSETS = path.join(MONITOR_DIR, "token-offsets.json");
export const TOKEN_BUCKETS = path.join(MONITOR_DIR, "token-buckets.json");
const BACKFILL_CAP = 4 * 1024 * 1024; // first-pass per-file tail cap
const FILE_READ_CAP = 8 * 1024 * 1024; // max bytes read from a single file per scan call
const SCAN_BYTE_BUDGET = 4 * 1024 * 1024; // max bytes read per scan call, once a minute (backfill spreads over ticks)

export interface ModelStat {
  tokens: number; // in + out + cache-write
  inTok: number;
  outTok: number;
  cwTok: number;
  crTok: number; // cache-read tokens; NOT included in `tokens` (see tokensOfLine)
}

export interface TokenUsage {
  fiveHour: number;
  sevenDay: number;
  hourly: { hour: number; tokens: number }[]; // last 48 hourly buckets
  bySession5h: Record<string, number>; // top 5h consumers by session id
  byModel7d: Record<string, ModelStat>; // 7d totals per model id
}

function tokensOfLine(obj: any): { t: number; i: number; o: number; c: number; cr: number } | null {
  const u = obj?.message?.usage;
  if (!u) return null;
  // `t` (input + output + cache-write) is the headline 5h/7d token count and must
  // KEEP excluding cache_read: it is huge and counts minimally toward limits, so
  // including it would drown out the real signal. cache_read is still returned
  // separately (`cr`) so per-model cost estimates can account for it (bills at
  // ~10% of input price, see estimateCostUsd).
  const i = u.input_tokens || 0;
  const o = u.output_tokens || 0;
  const c = u.cache_creation_input_tokens || 0;
  const cr = u.cache_read_input_tokens || 0;
  const t = i + o + c;
  return t ? { t, i, o, c, cr } : null;
}

function normalizeModelStat(m: any): ModelStat {
  return {
    tokens: typeof m?.tokens === "number" ? m.tokens : 0,
    inTok: typeof m?.inTok === "number" ? m.inTok : 0,
    outTok: typeof m?.outTok === "number" ? m.outTok : 0,
    cwTok: typeof m?.cwTok === "number" ? m.cwTok : 0,
    crTok: typeof m?.crTok === "number" ? m.crTok : 0, // absent on stores written before this field existed
  };
}

// Bumped 3 (was 2) alongside the requestId-dedup fix below: a pre-fix v2 store's
// totals are inflated 2-3x by counting every content-block line of a turn
// instead of once per turn, so it is wiped rather than migrated (see
// loadBucketStore) — future numbers are honest instead of a stale+correct mix.
const BUCKET_STORE_VERSION = 3;

/**
 * On-disk bucket store. v2 added per-session and per-model hourly buckets;
 * v3 adds per-line requestId dedup (see scanTokenUsage) and per-model cache-read
 * tracking. A v1 file (plain hour->tokens map) is migrated in place on first
 * load; any other stale/unrecognized version is wiped (see BUCKET_STORE_VERSION).
 */
interface BucketStore {
  v: typeof BUCKET_STORE_VERSION;
  global: Record<string, number>; // hour -> tokens
  session: Record<string, number>; // "hour:sessionId" -> tokens
  model: Record<string, ModelStat>; // "hour:modelId" -> stat
}

function loadBucketStore(file: string): { store: BucketStore; wiped: boolean } {
  const raw = readJson<Record<string, unknown>>(file, {});
  if (raw.v === BUCKET_STORE_VERSION && raw.global && typeof raw.global === "object") {
    const modelRaw = ((raw.model as Record<string, unknown>) ?? {}) as Record<string, unknown>;
    const model: Record<string, ModelStat> = {};
    for (const [k, v] of Object.entries(modelRaw)) model[k] = normalizeModelStat(v);
    return {
      store: {
        v: BUCKET_STORE_VERSION,
        global: (raw.global as Record<string, number>) ?? {},
        session: ((raw.session as Record<string, number>) ?? {}) as Record<string, number>,
        model,
      },
      wiped: false,
    };
  }
  if (raw.v === undefined) {
    // True v1 file: a flat hour->tokens map, no version tag at all. An empty
    // file also lands here — both are safe to keep byte offsets for.
    const global: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number") global[k] = v;
    return { store: { v: BUCKET_STORE_VERSION, global, session: {}, model: {} }, wiped: false };
  }
  // Stale/unrecognized version (e.g. a pre-dedup v2 store) — wipe rather than
  // migrate so future totals are honest instead of a mix of inflated old data.
  // `wiped` tells scanTokenUsage to also drop its byte offsets, so the recent
  // window (BACKFILL_CAP per file) is re-counted with dedup instead of every
  // total restarting from zero.
  return { store: { v: BUCKET_STORE_VERSION, global: {}, session: {}, model: {} }, wiped: true };
}

function readJson<T>(file: string, fallback: T): T {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    // Guard against a literal "null"/array/primitive (e.g. a truncated write):
    // returning those would make the caller's object access throw.
    return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Write atomically (temp + rename) so a mid-write kill cannot truncate the
 * target. The temp name is unique per write: every VS Code window rewrites the
 * shared files, and one fixed temp let a window truncate the temp file another
 * was renaming, leaving the target briefly empty.
 */
function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp may not have been created */
    }
    throw e;
  }
}

export interface TokenScanOpts {
  maxBytesPerCall?: number;
  offsetsFile?: string;
  bucketsFile?: string;
  backfillCap?: number; // overridable for tests
  fileReadCap?: number; // overridable for tests
  persist?: boolean; // false: the totals still count the unread tail, but neither cache file is written (observer mode)
}

export function scanTokenUsage(
  transcripts: { path: string }[],
  now: number,
  opts: TokenScanOpts = {},
): TokenUsage {
  const offsetsFile = opts.offsetsFile ?? TOKEN_OFFSETS;
  const bucketsFile = opts.bucketsFile ?? TOKEN_BUCKETS;
  const maxBytesPerCall = opts.maxBytesPerCall ?? SCAN_BYTE_BUDGET;
  const backfillCap = opts.backfillCap ?? BACKFILL_CAP;
  const fileReadCap = opts.fileReadCap ?? FILE_READ_CAP;
  const offsets = readJson<Record<string, { offset: number; size: number; lastReq?: string }>>(offsetsFile, {});
  const { store, wiped } = loadBucketStore(bucketsFile);
  if (wiped) {
    // The bucket store was discarded (version bump). The old offsets point at
    // EOF for already-counted bytes, so keeping them would freeze every total
    // at zero until new activity. Drop them: each file re-counts its recent
    // BACKFILL_CAP tail (with dedup) over the next few scan ticks.
    for (const k of Object.keys(offsets)) delete offsets[k];
  }
  const buckets = store.global;
  let bytesRead = 0;

  for (const t of transcripts) {
    if (bytesRead >= maxBytesPerCall) break; // resume remaining files next call (offsets persist)
    let st: fs.Stats;
    try {
      st = fs.statSync(t.path);
    } catch {
      continue;
    }
    const prev = offsets[t.path];
    let start = prev ? prev.offset : Math.max(0, st.size - backfillCap);
    // Dedup state (see below) persists across incremental scans of the same file;
    // a rotation/truncation loses byte-continuity so the dedup context is stale too.
    let lastReq = prev?.lastReq;
    if (prev && st.size < prev.size) {
      start = Math.max(0, st.size - backfillCap); // rotated/truncated
      lastReq = undefined;
    }
    if (start >= st.size) {
      offsets[t.path] = { offset: st.size, size: st.size, lastReq };
      continue;
    }

    // Bounded read: never more than fileReadCap or the remaining budget, so a huge
    // delta cannot exhaust memory, and the offset always advances (no infinite re-read).
    const want = Math.min(st.size - start, fileReadCap, maxBytesPerCall - bytesRead);
    if (want <= 0) break;
    let chunk = "";
    let read = 0;
    try {
      const fd = fs.openSync(t.path, "r");
      try {
        const buf = Buffer.alloc(want);
        read = fs.readSync(fd, buf, 0, want, start);
        chunk = buf.toString("utf8", 0, read);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    bytesRead += read;
    const atEof = start + read >= st.size;

    const lastNl = chunk.lastIndexOf("\n");
    if (lastNl < 0) {
      // No complete line in this chunk.
      if (atEof) offsets[t.path] = { offset: start, size: st.size, lastReq }; // last line still being written
      else offsets[t.path] = { offset: start + read, size: st.size, lastReq }; // skip past an over-long line
      continue;
    }
    const body = chunk.slice(0, lastNl);
    // Advance by BYTES (not char index) so multi-byte UTF-8 does not drift the offset.
    const consumed = Buffer.byteLength(chunk.slice(0, lastNl + 1), "utf8");
    const lines = body.split("\n");
    // Backfill starts mid-file -> drop the first (partial) line, UNLESS `start` is
    // exactly on a line boundary (the preceding byte is a newline), in which case the
    // first line is complete and must be kept.
    let startIdx = 0;
    if (!prev && start > 0) {
      startIdx = 1;
      try {
        const fd2 = fs.openSync(t.path, "r");
        try {
          const b = Buffer.alloc(1);
          fs.readSync(fd2, b, 0, 1, start - 1);
          if (b[0] === 0x0a) startIdx = 0;
        } finally {
          fs.closeSync(fd2);
        }
      } catch {
        /* keep startIdx = 1 */
      }
    }

    for (let i = startIdx; i < lines.length; i++) {
      const s = lines[i];
      if (!s.includes('"usage"')) continue; // only a line with a usage object counts: prompts and tool results are never parsed
      let obj: any;
      try {
        obj = JSON.parse(s);
      } catch {
        continue;
      }
      if (obj.type !== "assistant") continue;
      // Claude Code writes one API turn as MULTIPLE consecutive jsonl lines (one per
      // content block: thinking/text/tool_use) and stamps the IDENTICAL usage object
      // on each. Dedup by request id so a turn is only counted once. Fallback chain:
      // top-level requestId -> message.id -> undefined (never dedup that line, so an
      // untagged line is always counted, worst case once extra).
      const reqKey: string | undefined =
        typeof obj.requestId === "string"
          ? obj.requestId
          : typeof obj.message?.id === "string"
            ? obj.message.id
            : undefined;
      const isDup = reqKey !== undefined && reqKey === lastReq;
      if (reqKey !== undefined) lastReq = reqKey;
      if (isDup) continue;
      const tok = tokensOfLine(obj);
      if (!tok) continue;
      const ms = Date.parse(obj.timestamp);
      if (!Number.isFinite(ms)) continue;
      const hour = Math.floor(ms / 1000 / 3600);
      buckets[hour] = (buckets[hour] || 0) + tok.t;
      const sid = path.basename(t.path, ".jsonl");
      const skey = `${hour}:${sid}`;
      store.session[skey] = (store.session[skey] || 0) + tok.t;
      const model = typeof obj.message?.model === "string" ? obj.message.model : "unknown";
      const mkey = `${hour}:${model}`;
      const m = store.model[mkey] ?? { tokens: 0, inTok: 0, outTok: 0, cwTok: 0, crTok: 0 };
      m.tokens += tok.t;
      m.inTok += tok.i;
      m.outTok += tok.o;
      m.cwTok += tok.c;
      m.crTok += tok.cr;
      store.model[mkey] = m;
    }
    offsets[t.path] = { offset: start + consumed, size: st.size, lastReq };
  }

  const cutoffHour = Math.floor((now - 8 * 86400) / 3600);
  for (const k of Object.keys(buckets)) if (parseInt(k, 10) < cutoffHour) delete buckets[k];
  for (const k of Object.keys(store.session)) if (parseInt(k, 10) < cutoffHour) delete store.session[k];
  for (const k of Object.keys(store.model)) if (parseInt(k, 10) < cutoffHour) delete store.model[k];

  // Prune offsets of transcripts that fell out of the scan window so the
  // offsets file cannot grow without bound over months of sessions. Already-
  // counted tokens stay in `buckets`; a pruned file that reappears would be
  // outside the 7d window anyway.
  const known = new Set(transcripts.map((t) => t.path));
  const offsetKeys = Object.keys(offsets);
  if (offsetKeys.length > known.size + 100) {
    for (const k of offsetKeys) if (!known.has(k)) delete offsets[k];
  }

  if (opts.persist !== false) {
    try {
      atomicWrite(offsetsFile, JSON.stringify(offsets));
    } catch {
      /* ignore */
    }
    try {
      atomicWrite(bucketsFile, JSON.stringify(store));
    } catch {
      /* ignore */
    }
  }

  const nowHour = Math.floor(now / 3600);
  const fiveCutHour = Math.floor((now - 5 * 3600) / 3600);
  const sevenCutHour = Math.floor((now - 7 * 86400) / 3600);
  let fiveHour = 0;
  let sevenDay = 0;
  for (const [k, v] of Object.entries(buckets)) {
    const hr = parseInt(k, 10);
    if (hr >= fiveCutHour) fiveHour += v;
    if (hr >= sevenCutHour) sevenDay += v;
  }
  const hourly: { hour: number; tokens: number }[] = [];
  for (let hr = nowHour - 47; hr <= nowHour; hr++) hourly.push({ hour: hr, tokens: buckets[hr] || 0 });

  // Per-session 5h totals (top 8 consumers).
  const bySessionAll: Record<string, number> = {};
  for (const [k, v] of Object.entries(store.session)) {
    if (parseInt(k, 10) < fiveCutHour) continue;
    const idx = k.indexOf(":");
    if (idx < 0) continue;
    const sid = k.slice(idx + 1);
    bySessionAll[sid] = (bySessionAll[sid] || 0) + v;
  }
  const bySession5h: Record<string, number> = {};
  for (const [sid, v] of Object.entries(bySessionAll).sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    bySession5h[sid] = v;
  }

  // Per-model 7d totals.
  const byModel7d: Record<string, ModelStat> = {};
  for (const [k, m] of Object.entries(store.model)) {
    if (parseInt(k, 10) < sevenCutHour) continue;
    const idx = k.indexOf(":");
    if (idx < 0) continue;
    const id = k.slice(idx + 1);
    const agg = byModel7d[id] ?? { tokens: 0, inTok: 0, outTok: 0, cwTok: 0, crTok: 0 };
    agg.tokens += m.tokens;
    agg.inTok += m.inTok;
    agg.outTok += m.outTok;
    agg.cwTok += m.cwTok;
    agg.crTok += m.crTok;
    byModel7d[id] = agg;
  }

  return { fiveHour, sevenDay, hourly, bySession5h, byModel7d };
}
