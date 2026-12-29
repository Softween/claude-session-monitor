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
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { HOME } from "./core";
import type { LiveSession } from "./wakeTabs";

export const OWNERS_DIR = path.join(HOME, ".claude", "state", "remote-tab", "owners");
export const REMOTE_TAB = path.join(HOME, ".claude", "bin", "remote-tab");
const OPEN_MS = 90_000; // it copies the transcript over the network first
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

/** Opens a session of another Mac in a tab of this one's window; its process stays there. Why not ("" without a reason to show), undefined once it is open. */
export function openFromMac(sid: string, machineId: string | undefined, tool = REMOTE_TAB, timeout = OPEN_MS): Promise<string | undefined> {
  if (!machineId || !MACHINE_ID.test(machineId) || !SESSION_ID.test(sid) || !fs.existsSync(tool)) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(tool, ["open", sid, machineId], { encoding: "utf8", timeout }, (error, _out, stderr) => {
      if (!error) return resolve(undefined);
      if (error.killed) return resolve(`it took longer than ${timeout / 1000} s`);
      const said = stderr.trim().split("\n").at(-1) ?? "";
      resolve(said.replace(/^remote-tab: /, "").slice(0, 200) || "remote-tab failed");
    });
  });
}
