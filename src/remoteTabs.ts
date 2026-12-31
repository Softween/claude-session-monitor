/**
 * remoteTabs.ts - Claude sessions that live on another Mac. remote-tab (a separate tool, like
 * macpair) opens a tab in a window here whose `claude` runs on another Mac: the process of the
 * tab is then a small relay. What there is of such a session on this computer: the relay's
 * record in ~/.claude/sessions, which names the Mac (`remote`), a copy of the transcript, and a
 * file in OWNERS_DIR that says where the conversation lives, also after its tab was closed. The
 * hooks run over there, so there is no hook record.
 *
 * Only its tab may start such a session here (Claude Code's start goes to its Mac). `claude
 * --resume` in a terminal would run the same conversation twice.
 *
 * No `vscode` import.
 */
import { execFile, spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { HOME, PROJECTS_DIR, pidAlive, type RecentTranscript } from "./core";
import { plainText, truncate } from "./view";
import type { LiveSession } from "./wakeTabs";

export const REMOTE_TAB_DIR = path.join(HOME, ".claude", "state", "remote-tab");
export const OWNERS_DIR = path.join(REMOTE_TAB_DIR, "owners");
const HOLDERS_DIR = path.join(REMOTE_TAB_DIR, "holders"); // of the sessions that run here for a tab on another Mac
const ASLEEP_DIR = path.join(HOME, ".claude", "state", "prompt-split", "inject"); // <pid>.asleep: a tab whose CLI was ended to save memory and starts again with the next message
export const REMOTE_TAB_LOG = path.join(REMOTE_TAB_DIR, "log.jsonl");
export const REMOTE_TAB = path.join(HOME, ".claude", "bin", "remote-tab");
/** <session>.json: remote-tab asks this Mac's windows to close that session's tab, because it was closed or taken over from the Mac the user sits at. */
export const CLOSE_DIR = path.join(REMOTE_TAB_DIR, "close");
const CLOSE_FRESH_SEC = 120; // VS Code can take a minute to record which session a tab holds
const CLOCK_SLACK_SEC = 5;
const IDLE_FRESH_SEC = 60; // the relay writes it about every 20 s while the line stands
const LOOK_AGAIN_MS = 10_000;
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MACHINE_ID = /^[A-Za-z0-9][\w-]{0,63}$/;
const UNKNOWN = "another Mac";

/** The Mac an owner file names, undefined for this one. A file that cannot be read may name another. */
function macIn(text: string): string | undefined {
  try {
    const owner = JSON.parse(text) as { mac?: unknown; here?: unknown };
    if (owner.here === true) return undefined;
    if (typeof owner.mac === "string" && owner.mac) return owner.mac;
  } catch {
    /* being written, or damaged */
  }
  return UNKNOWN;
}

/** The other Mac session `sid` lives on; undefined when it lives here. */
export function livesOn(sid: string, dir = OWNERS_DIR): string | undefined {
  if (!/^[\w-]+$/.test(sid)) return undefined;
  try {
    return macIn(fs.readFileSync(path.join(dir, `${sid}.json`), "utf8"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : UNKNOWN;
  }
}

/** Its CLI on that Mac is idle with nothing at work behind it, as the relay of its tab last heard; false when that is not known. */
export function idleOn(sid: string, machineId: string | undefined, nowSec: number, dir = OWNERS_DIR): boolean {
  try {
    const { mac, idle, at } = JSON.parse(fs.readFileSync(path.join(dir, `${sid}.json`), "utf8")) as { mac?: unknown; idle?: unknown; at?: unknown };
    return SESSION_ID.test(sid) && !!machineId && mac === machineId && idle === true && typeof at === "number" && Math.abs(nowSec - at) <= IDLE_FRESH_SEC;
  } catch {
    return false;
  }
}

/** An owner file says that session `sid` lives here: this Mac took it over from another, whose list may not know yet. */
export function livesHere(sid: string, dir = OWNERS_DIR): boolean {
  try {
    return SESSION_ID.test(sid) && (JSON.parse(fs.readFileSync(path.join(dir, `${sid}.json`), "utf8")) as { here?: unknown }).here === true;
  } catch {
    return false;
  }
}

/** The sessions among `ids` that live on another Mac, each with that Mac's id. */
export async function readOwners(ids: Iterable<string>, dir = OWNERS_DIR): Promise<Map<string, string>> {
  const names = new Set(await fs.promises.readdir(dir).catch((): string[] => []));
  const macs = new Map<string, string>();
  const read = async (id: string): Promise<void> => {
    const mac = await fs.promises.readFile(path.join(dir, `${id}.json`), "utf8").then(macIn, () => UNKNOWN);
    if (mac) macs.set(id, mac);
  };
  await Promise.all([...ids].filter((id) => names.has(`${id}.json`)).map(read));
  return macs;
}

export interface RemoteSession {
  mac: string; // the id of the Mac it lives on
  tab?: Pick<LiveSession, "status" | "statusMs">; // it has a tab in a window here: the state its record gives
}

/** By session id: those with an owner file and those whose relay runs here. */
export function remoteSessions(live: readonly LiveSession[], owners: ReadonlyMap<string, string>): Map<string, RemoteSession> {
  const out = new Map<string, RemoteSession>([...owners].map(([sid, mac]) => [sid, { mac }]));
  for (const { sessionId, remote, status, statusMs } of live) if (remote) out.set(sessionId, { mac: remote, tab: { status, statusMs } });
  return out;
}

/**
 * The transcripts of the sessions whose relay runs here. Without a hook record nothing else names them all the time: the
 * scan for recent ones finds a new one late and drops one that is idle for hours.
 */
export class RelayTranscripts {
  private readonly paths = new Map<string, string>();
  private readonly lookedMs = new Map<string, number>();

  constructor(private readonly root = PROJECTS_DIR) {}

  async find(sids: readonly string[], nowMs = Date.now()): Promise<RecentTranscript[]> {
    const due = sids.filter((sid) => SESSION_ID.test(sid) && !this.paths.has(sid) && nowMs - (this.lookedMs.get(sid) ?? 0) >= LOOK_AGAIN_MS);
    const folders = due.length ? await fs.promises.readdir(this.root).catch((): string[] => []) : [];
    for (const sid of due) {
      this.lookedMs.set(sid, nowMs);
      const files = folders.map((folder) => path.join(this.root, folder, `${sid}.jsonl`));
      const there = await Promise.all(files.map((file) => fs.promises.access(file).then(() => file, () => undefined)));
      const file = there.find(Boolean);
      if (file) this.paths.set(sid, file);
    }
    return sids.flatMap((sessionId) => {
      const file = this.paths.get(sessionId);
      return file ? [{ sessionId, path: file, mtimeMs: 0 }] : [];
    });
  }
}

/** The JSON files of `dir` whose name ends with `ext`; those that cannot be read are left out. */
function records(dir: string, ext: string): Record<string, unknown>[] {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(ext)).flatMap((n) => {
      try {
        const row = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as Record<string, unknown> | null;
        return row ? [row] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return []; // no such folder
  }
}

/** What has a session open on this Mac beside what its live record says: a tab whose CLI sleeps, or a holder that serves its tab on another Mac. */
export type Hold = "asleep" | "served";

const HOLDER_COMMAND: Record<Hold, string> = { asleep: "prompt-split", served: "remote-tab hold" };

/** The sessions held that way, by id. The file of a holder that was killed stays, and its pid goes to another process later: the command tells. */
export function readHolds(): Map<string, Hold> {
  const found = [
    ...records(ASLEEP_DIR, ".asleep").map((r) => ({ sid: r.session_id as string, pid: r.wrapper_pid as number, hold: "asleep" as Hold })),
    ...records(HOLDERS_DIR, ".lock").map((r) => ({ sid: r.sid as string, pid: r.pid as number, hold: "served" as Hold })),
  ].filter((h) => pidAlive(h.pid) === true);
  if (!found.length) return new Map();
  const ps = spawnSync("ps", ["-ww", "-o", "pid=,command=", "-p", found.map((h) => h.pid).join()], { encoding: "utf8", timeout: 3000 });
  const lines = (ps.stdout ?? "").split("\n").map((line) => line.trim());
  const holds = (h: (typeof found)[number]): boolean => ps.status === null || lines.some((l) => l.startsWith(`${h.pid} `) && l.includes(HOLDER_COMMAND[h.hold])); // null: ps gave no answer
  return new Map(found.filter(holds).map((h) => [h.sid, h.hold]));
}

/** The Mac (`seat`) remote-tab's log names for the tab of holder `key`; undefined when it names none. */
async function seatOf(key: string): Promise<string | undefined> {
  const lines = (await fs.promises.readFile(REMOTE_TAB_LOG, "utf8").catch(() => "")).split("\n");
  for (const line of lines.reverse()) {
    if (!line.includes(key)) continue;
    try {
      const row = JSON.parse(line) as { action?: unknown; key?: unknown; seat?: unknown };
      if (row.action === "start" && row.key === key && typeof row.seat === "string" && MACHINE_ID.test(row.seat)) return row.seat;
    } catch {
      /* cut off */
    }
  }
  return undefined;
}

/** The sessions that run here for a tab on another Mac, each with that Mac's id. Read on every refresh, so a holder's process and Mac are looked up once. */
export class ServedTabs {
  private readonly seats = new Map<string, string>(); // by "<holder key> <pid>"; "": that pid is another process by now

  async read(): Promise<Map<string, string>> {
    const files = (await fs.promises.readdir(HOLDERS_DIR).catch((): string[] => [])).filter((n) => n.endsWith(".lock"));
    const served = new Map<string, string>();
    const look = async (file: string): Promise<void> => {
      try {
        const { sid, pid } = JSON.parse(await fs.promises.readFile(path.join(HOLDERS_DIR, file), "utf8")) as { sid: string; pid: number };
        const seat = SESSION_ID.test(sid) && pidAlive(pid) === true ? await this.seat(path.basename(file, ".lock"), pid) : "";
        if (seat) served.set(sid, seat);
      } catch {
        /* being written, or gone */
      }
    };
    await Promise.all(files.map(look));
    return served;
  }

  private async seat(key: string, pid: number): Promise<string> {
    const holder = `${key} ${pid}`;
    const known = this.seats.get(holder);
    if (known !== undefined) return known;
    const command = await new Promise<string>((resolve) => {
      execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }, (_error, out) => resolve(out));
    });
    if (!command) return ""; // ps gave no answer: the next refresh asks again
    const seat = command.includes(`${HOLDER_COMMAND.served} ${key}`) ? await seatOf(key) : "";
    if (seat !== undefined) this.seats.set(holder, seat);
    return seat ?? UNKNOWN;
  }
}

export interface CloseRequest {
  sid: string;
  force: boolean; // also when the session is at work in a window here by now
  ms: number; // when it was written, by this Mac's clock
}

export const dropCloseRequest = (sid: string, dir = CLOSE_DIR): Promise<void> => fs.promises.rm(path.join(dir, `${sid}.json`), { force: true });

/** The tabs this Mac's windows are asked to close. A file that is too old, from the future or not in order is removed, and nothing done for it. */
export async function readCloseRequests(nowSec: number, dir = CLOSE_DIR): Promise<CloseRequest[]> {
  const files = await fs.promises.readdir(dir).catch((): string[] => []);
  const read = async (sid: string): Promise<CloseRequest[]> => {
    const text = await fs.promises.readFile(path.join(dir, `${sid}.json`), "utf8").catch(() => undefined);
    if (text === undefined) return []; // another window was faster
    try {
      const { sid: named, ts, force } = JSON.parse(text) as { sid?: unknown; ts?: unknown; force?: unknown };
      const fresh = typeof ts === "number" && nowSec - ts <= CLOSE_FRESH_SEC && ts - nowSec <= CLOCK_SLACK_SEC;
      if (named === sid && SESSION_ID.test(sid) && fresh) return [{ sid, force: force === true, ms: ts * 1000 }];
    } catch {
      /* remote-tab writes it in one step: this is not from it */
    }
    await dropCloseRequest(sid, dir);
    return [];
  };
  return (await Promise.all(files.filter((name) => name.endsWith(".json")).map((name) => read(name.slice(0, -5))))).flat();
}

/** A remote-tab of any window is bringing the session to this Mac right now; also when that cannot be told. No file says so until it arrived. */
export function onItsWay(sid: string): boolean {
  if (!SESSION_ID.test(sid) || !fs.existsSync(REMOTE_TAB)) return false;
  return spawnSync("pgrep", ["-f", `remote-tab open ${sid}`], { timeout: 3000 }).status !== 1; // 1: no such process
}

/** Why remote-tab did not do it. */
export interface Failure {
  why: string; // "" without a reason to show
  refused: boolean; // for what would be lost, all of it in `why`: --force does it anyway. false: force changes nothing, or nobody answered
}

const REFUSED = 1; // remote-tab's exit code then

/** Runs remote-tab for session `sid` of another Mac. It is never stopped halfway, neither for its time nor for its output: that Mac may have let go of the session already. */
function remoteTab(tool: string, word: "open" | "close", sid: string, machineId: string | undefined, ...more: string[]): Promise<Failure | undefined> {
  if (!machineId || !MACHINE_ID.test(machineId) || !SESSION_ID.test(sid) || !fs.existsSync(tool)) return Promise.resolve({ why: "", refused: false });
  return new Promise((resolve) => {
    execFile(tool, [word, sid, machineId, ...more], { encoding: "utf8", maxBuffer: Infinity }, (error, _out, stderr) => {
      if (!error) return resolve(undefined);
      const said = stderr.trim().split("\n").at(-1) ?? "";
      resolve({ why: plainText(truncate(said.replace(/^remote-tab: /, ""), 600)) || "remote-tab failed", refused: error.code === REFUSED });
    });
  });
}

/**
 * Opens a session of another Mac in a tab of this one's window; its process stays there. Why not, undefined once it is open.
 * A `refused` one is at work: it comes by itself when that is over, or with `force` at once, which ends its turn.
 */
export const openFromMac = (sid: string, machineId: string | undefined, force = false, tool = REMOTE_TAB): Promise<Failure | undefined> =>
  remoteTab(tool, "open", sid, machineId, force ? "--force" : "--later");

/** Ends a session of another Mac and has its tab closed there and here; its files stay. `force`: whatever it does. Why not, undefined once it is over. */
export const closeOnMac = (sid: string, machineId: string | undefined, force: boolean, tool = REMOTE_TAB): Promise<Failure | undefined> =>
  remoteTab(tool, "close", sid, machineId, ...(force ? ["--force"] : []));
