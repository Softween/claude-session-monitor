/**
 * openHere.ts - what a click on a Claude session does when neither a tab nor a
 * terminal of this window holds it. Every window on a computer lists the sessions
 * of all of them, a Remote-SSH window also those of the windows on that computer's
 * own screen, so the clicked session often runs in a window the user cannot see.
 *
 * A session that runs nowhere opens in a tab here. One that is idle or waits for
 * an answer is moved after the user agrees: its process is stopped first and the
 * tab opens only once that process is gone, because two processes on one session
 * mix up its transcript. Claude Code's own check for that is skipped when a
 * claudeProcessWrapper is set. A working session stays where it is.
 *
 * No `vscode` import: runtime.ts injects the editor side (MoveDeps).
 */
import * as path from "path";
import type { Hold } from "./remoteTabs";
import type { LiveSession } from "./wakeTabs";

const EXIT_WAIT_MS = 10_000; // Claude Code runs its SessionEnd hooks before it exits
const EXIT_POLL_MS = 200;
const STAYS: Record<"working" | "remote" | Hold, string> = {
  working: "it started working again",
  remote: "it runs on another Mac",
  asleep: "a tab in another window has it open, asleep",
  served: "its tab is in the window of another Mac",
};

export type Whereabouts =
  | { kind: "closed" } // no process runs it
  | { kind: "movable"; pids: number[]; asking: boolean } // idle, or `asking`: it waits for an answer
  | { kind: "remote"; mac: string } // on another Mac: the process here only relays its tab (remoteTabs.ts), ending that moves nothing
  | { kind: "held"; by: Hold } // a tab that no process here shows would go on with it as well
  | { kind: "working" }; // in the middle of a turn, or its state is unknown

/** Where session `sid` runs. `hookPidAlive`: the pid its hook recorded still runs, so without a record its state is unknown. */
export function whereabouts(sid: string, live: readonly LiveSession[], hookPidAlive: boolean, hold?: Hold): Whereabouts {
  const own = live.filter((s) => s.sessionId === sid);
  const mac = own.find((s) => s.remote)?.remote;
  if (mac) return { kind: "remote", mac };
  if (hold) return { kind: "held", by: hold };
  if (own.length === 0) return hookPidAlive ? { kind: "working" } : { kind: "closed" };
  if (!own.every((s) => s.status === "idle" || s.status === "waiting")) return { kind: "working" };
  return { kind: "movable", pids: own.map((s) => s.pid), asking: own.some((s) => s.status === "waiting") };
}

/**
 * Claude Code finds a session by the folder it was started in: the transcript lies in
 * ~/.claude/projects/<folder with every other character as "-">/. Only a session of
 * this window's folder can open in a tab here; any other would start a new conversation.
 */
export function startedIn(folder: string | undefined, transcriptPath: string | undefined): boolean {
  if (!folder || !transcriptPath) return false;
  return path.basename(path.dirname(transcriptPath)) === folder.replace(/[^a-zA-Z0-9]/g, "-");
}

export interface MoveDeps {
  locate(): Whereabouts; // read again right before the stop
  isClaude(pid: number): Promise<boolean>; // the pid still is a Claude process
  stop(pid: number): void; // SIGTERM
  alive(pid: number): boolean;
  open(): PromiseLike<unknown>;
  sleep(ms: number): Promise<void>;
  now?(): number;
}

/** Why a session found there is not moved; undefined when it may be. */
const staysThere = (at: Whereabouts): string | undefined =>
  at.kind === "held" ? STAYS[at.by] : at.kind === "working" || at.kind === "remote" ? STAYS[at.kind] : undefined;

/** Stops the session's process and opens the session here; the reason when it was not opened. */
export async function moveHere(d: MoveDeps): Promise<string | undefined> {
  const now = d.now ?? Date.now;
  const at = d.locate();
  const stays = staysThere(at);
  if (stays) return stays;
  if (at.kind === "movable") {
    for (const pid of at.pids) if (!(await d.isClaude(pid))) return `process ${pid} could not be confirmed as Claude`;
    const still = d.locate();
    const staysNow = staysThere(still);
    if (staysNow) return staysNow;
    if (still.kind !== "movable" || still.pids.join() !== at.pids.join()) return "its process changed meanwhile"; // the pid can be on another conversation by now
    for (const pid of at.pids) if (d.alive(pid)) d.stop(pid);
    const until = now() + EXIT_WAIT_MS;
    while (at.pids.some((pid) => d.alive(pid))) {
      if (now() >= until) return `its process did not end within ${EXIT_WAIT_MS / 1000} s`;
      await d.sleep(EXIT_POLL_MS);
    }
  }
  await d.open();
  return undefined;
}
