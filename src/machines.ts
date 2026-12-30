/**
 * machines.ts - the sessions of other Macs in the Agent Sessions list. macpair
 * (a separate tool that links Macs) keeps the last snapshot of each in a file of the folder "peers" beside
 * PEER_FILE: its live Claude sessions and, under "panel", the rows the monitor
 * there shows. For that every window writes the sessions open in any window of its
 * Mac to ROWS_FILE, which macpair carries over. PEER_FILE is one of them again; a macpair that knows
 * one other Mac writes only this. Without any the list stays that of one computer
 * and nothing is written. No vscode import.
 */
import * as fs from "fs";
import * as path from "path";
import { fmtClock } from "./closingBuckets";
import { HOME, MONITOR_DIR, type Move } from "./core";
import { defaultCapabilities, sessionKey, type SessionBucket, type SessionView } from "./providers/types";
import { plainText } from "./view";

export const PEER_FILE = path.join(HOME, ".claude", "state", "macpair", "peer.json");
export const ROWS_FILE = path.join(MONITOR_DIR, "panel", "rows.json"); // a folder of its own: files beside the hook records are read as sessions
export const ROWS_VERSION = 1;

const FRESH_SEC = 120; // macpair sends a snapshot every 15 s
const GONE_SEC = 24 * 3600; // a Mac silent for a day is no longer part of the list
const WRITE_EVERY_MS = 10_000;

/** What a row needs on another Mac; the process, the transcript and the tab stay here. */
const SHARED = [
  "key", "provider", "sessionId", "title", "bucket", "sub", "tooltip", "lastActivityMs", "stale",
  "resetText", "closing", "closingTiming", "followed", "model", "effort", "cwd", "cwdLabel", "project", "account", "worksOn",
] as const;
export type SharedRow = Pick<SessionView, (typeof SHARED)[number]>;

export function sharedRow(v: SessionView): SharedRow {
  return Object.fromEntries(SHARED.filter((k) => v[k] !== undefined).map((k) => [k, v[k]])) as unknown as SharedRow;
}

export interface Peer {
  other: string;
  id: string;
  views: SessionView[]; // the other Mac's sessions, each with `machine` set
  listed: string[]; // keys of those its own panel lists right now
  moves: [string, Move][]; // its sessions whose work goes on in a new tab: only that Mac has relay's mark
  wakes: [string, boolean][]; // whether each of its sessions has a wake-up ahead
  note: string; // why there are none ("" while the link works)
}

/** All other Macs together. */
export interface Peers extends Pick<Peer, "views" | "note"> {
  own: string; // the name of this Mac
  others: string[];
  names: ReadonlyMap<string, string>; // of the others, by id
  listed: ReadonlySet<string>;
  moves: ReadonlyMap<string, Move>; // by session id
  wakes: ReadonlyMap<string, boolean>; // by session id; one no Mac lists is not in it
}

type Raw = Record<string, unknown>;
const BUCKETS: ReadonlySet<unknown> = new Set<SessionBucket>(["limited", "attention", "working", "ended", "unknown"]);
const CLOSINGS: ReadonlySet<unknown> = new Set(["done", "pending", "blocked"]);
const isObject = (x: unknown): x is Raw => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x : undefined);
const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const NO_ACTIONS = { focus: false, transcript: false, resume: false, kill: false, bulkInput: false };

/** A row the other Mac's monitor wrote; undefined when a field it cannot do without is missing. */
function fromRow(r: unknown, machine: string, machineId: string): SessionView | undefined {
  if (!isObject(r) || (r.provider !== "claude" && r.provider !== "codex") || !BUCKETS.has(r.bucket)) return undefined;
  const sessionId = str(r.sessionId);
  const title = str(r.title);
  if (!sessionId || !title) return undefined;
  const closing = isObject(r.closing) && CLOSINGS.has(r.closing.kind) && typeof r.closing.text === "string" ? r.closing : undefined;
  const timing = closing && isObject(r.closingTiming) ? r.closingTiming : undefined;
  return {
    key: sessionKey(r.provider, sessionId),
    provider: r.provider,
    sessionId,
    title,
    bucket: r.bucket as SessionBucket,
    sub: str(r.sub) ?? "unknown",
    detail: "",
    tooltip: `${str(r.tooltip) ?? title}\ncomputer: ${machine}`,
    capabilities: defaultCapabilities(r.provider, NO_ACTIONS),
    lastActivityMs: num(r.lastActivityMs) ?? 0,
    stale: r.stale === true,
    resetText: str(r.resetText),
    closing: closing as unknown as SessionView["closing"],
    closingTiming: timing ? { dueMs: num(timing.dueMs) ?? null, overdue: timing.overdue === true } : undefined,
    followed: r.followed === true || undefined,
    model: str(r.model),
    effort: str(r.effort),
    cwd: str(r.cwd),
    cwdLabel: str(r.cwdLabel),
    project: str(r.project),
    account: str(r.account),
    worksOn: Array.isArray(r.worksOn) ? r.worksOn.filter((x) => !!str(x)) : undefined,
    matchLabels: [],
    machine,
    machineId,
  };
}

/** Claude Code's own session states, as the monitor's groups. */
const STATES: Record<string, { bucket: SessionBucket; sub: string }> = {
  busy: { bucket: "working", sub: "working" },
  idle: { bucket: "attention", sub: "your turn" },
  waiting: { bucket: "attention", sub: "waiting for you" },
};

/** A session macpair itself lists: known by name, state and folder only (no monitor window wrote its row). */
function fromSession(s: unknown, machine: string, machineId: string): SessionView | undefined {
  if (!isObject(s) || !str(s.sid)) return undefined;
  const cwd = str(s.cwd);
  const { bucket, sub } = STATES[String(s.status)] ?? { bucket: "unknown", sub: "unknown" };
  const title = str(s.name) ?? `session ${String(s.sid).slice(0, 8)}`;
  const tooltip = [title, "provider: Claude", `status: ${sub}`, str(s.intent) ? `last prompt: ${s.intent}` : "", cwd ? `cwd: ${cwd}` : "", `id: ${s.sid}`];
  return fromRow(
    {
      provider: "claude",
      sessionId: s.sid,
      title,
      sub,
      bucket,
      tooltip: tooltip.filter(Boolean).join("\n"),
      cwd,
      cwdLabel: cwd && path.basename(cwd),
    },
    machine,
    machineId,
  );
}

function movesOf(sessions: unknown[]): [string, Move][] {
  return sessions.flatMap((s) => (isObject(s) && str(s.sid) && num(s.moved) !== undefined ? [[s.sid as string, { ts: s.moved as number, handedOver: s.handedOver === true }] as [string, Move]] : []));
}

/** Whether each session has a wake-up ahead: it ends with the session's process. */
function wakesOf(sessions: unknown[]): [string, boolean][] {
  return sessions.flatMap((s) => (isObject(s) && str(s.sid) ? [[s.sid as string, num(s.wake) !== undefined] as [string, boolean]] : []));
}

function parseSnap(text: string): Raw {
  try {
    const snap: unknown = JSON.parse(text);
    return isObject(snap) ? snap : {};
  } catch {
    return {};
  }
}

/** Another Mac as macpair last saw it; null when there is no snapshot, or that Mac was silent for a day. */
export function parsePeer(text: string, nowSec: number): Peer | null {
  const snap = parseSnap(text);
  const ts = num(snap.ts);
  if (ts === undefined || !Array.isArray(snap.sessions) || nowSec - ts > GONE_SEC) return null;
  const other = plainText(str(snap.label) ?? str(snap.machine) ?? "other Mac").slice(0, 40);
  const id = str(snap.machine) ?? "";
  if (nowSec - ts > FRESH_SEC) return { other, id, views: [], listed: [], moves: [], wakes: [], note: `${other}: no data since ${fmtClock(ts * 1000)}, macpair has no connection` };

  const panel = isObject(snap.panel) && snap.panel.v === ROWS_VERSION && Array.isArray(snap.panel.rows) ? { ts: num(snap.panel.ts) ?? 0, rows: snap.panel.rows } : undefined;
  const rows = (panel?.rows ?? []).map((r) => fromRow(r, other, id)).filter((v): v is SessionView => !!v);
  const listed = new Set(rows.map((v) => v.key));
  const writes = !!panel && nowSec - panel.ts <= FRESH_SEC;
  // While that Mac's panel writes its rows, a session it leaves out (an empty tab, an old one) stays out here too.
  const rest = writes ? [] : snap.sessions.map((s) => fromSession(s, other, id)).filter((v): v is SessionView => !!v && !listed.has(v.key));
  return { other, id, views: [...rows, ...rest], listed: writes ? [...listed] : [], moves: movesOf(snap.sessions), wakes: wakesOf(snap.sessions), note: "" };
}

/** Reads the snapshots of the other Macs and writes this window's rows, both off the main thread. */
export class MachineLink {
  private writtenMs = 0;
  private writing = false;

  constructor(
    private readonly peerFile = PEER_FILE,
    private readonly rowsFile = ROWS_FILE,
  ) {}

  async read(nowSec: number): Promise<Peers | null> {
    const text = (file: string): Promise<string> => fs.promises.readFile(file, "utf8").catch(() => "");
    const folder = path.join(path.dirname(this.peerFile), "peers");
    const files = (await fs.promises.readdir(folder).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    const first = await text(this.peerFile); // only this one says what this Mac is called
    const texts = files.length ? await Promise.all(files.map((f) => text(path.join(folder, f)))) : [first];
    const peers = texts.map((t) => parsePeer(t, nowSec)).filter((p): p is Peer => !!p);
    if (!peers.length) return null;
    return {
      own: str(parseSnap(first).other_label) ?? "this Mac",
      others: peers.map((p) => p.other),
      names: new Map(peers.map((p) => [p.id, p.other])),
      listed: new Set(peers.flatMap((p) => p.listed)),
      moves: new Map(peers.flatMap((p) => p.moves)),
      wakes: new Map(peers.flatMap((p) => p.wakes)),
      views: peers.flatMap((p) => p.views),
      note: peers.map((p) => p.note).filter(Boolean).join(" · "),
    };
  }

  /** The rows for the other Macs, at most every 10 s, or `atOnce`. Ended sessions stay out: they are history, not work. So do those of another Mac: it reports them itself. */
  async write(views: readonly SessionView[], nowMs: number, atOnce = false): Promise<void> {
    if (this.writing || (!atOnce && nowMs - this.writtenMs < WRITE_EVERY_MS)) return;
    this.writing = true;
    const tmp = `${this.rowsFile}.${process.pid}.tmp`;
    try {
      const rows = views.filter((v) => v.bucket !== "ended" && !v.machine && !v.runsOn).map(sharedRow);
      await fs.promises.mkdir(path.dirname(this.rowsFile), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(tmp, JSON.stringify({ v: ROWS_VERSION, ts: nowMs / 1000, rows }), { mode: 0o600 });
      await fs.promises.rename(tmp, this.rowsFile);
      this.writtenMs = nowMs;
    } catch (e) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    } finally {
      this.writing = false;
    }
  }
}
