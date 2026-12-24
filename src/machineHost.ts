/**
 * machineHost.ts: the name this machine reports to the relay, which keeps one session list per name. Two machines under
 * one name overwrite each other's list, and a session drops off the phone whenever the other machine reports (2026-12-24).
 * No vscode import.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** The chat service of the same machine (chat_tailer.py) reads this file too: both must report one name. */
export const PINNED_HOST_FILE = path.join(os.homedir(), ".claude", "state", "fleet-chat", "host");

/** The file's first line when it is a valid host name, else undefined. */
export function readPinnedHost(file: string = PINNED_HOST_FILE): string | undefined {
  try {
    const name = fs.readFileSync(file, "utf8").split("\n", 1)[0].trim();
    return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pinned name, else `remote.host`, else the OS host name. In a remote window (`remoteName` set) VS Code answers an
 * application setting from the computer the window is shown on, so `remote.host` names that one and is left out.
 */
export function machineHost(pinned: string | undefined, remoteName: string | undefined, setting: string, osName: string): string {
  return (pinned || (remoteName ? "" : setting) || osName).slice(0, 64);
}
