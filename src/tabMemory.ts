/**
 * tabMemory.ts - how much memory the Claude Code tabs hold and which window
 * should give its share back first, for the calm reload (dailyReload.ts).
 *
 * The tabs of a window share one renderer process, and windows whose first Claude
 * Code tab loaded while that process was still small share it too, remote ones
 * included; a window that comes later gets its own. The value is the largest
 * renderer VS Code's main process has (9.1 GB on 2026-12-25, the next one 0.8 GB). It runs on the computer that
 * shows the windows, so only a local window can measure it. Once a minute each
 * window writes a note to a folder on that computer: how many loaded Claude
 * Code tabs it holds, how long it is up and, in a local window, the footprint.
 * A remote window reads and writes there through VS Code (vscode-local:) and
 * takes the value from the notes, never from the computer it runs on.
 *
 * Which tabs are loaded: loadedClaudeTabs (kernel/editorTabs.ts).
 */
import * as path from "path";
import * as vscode from "vscode";
import { type LocalFs, shownFolders } from "./crashReload";
import { runTool } from "./remote";

// How long after a reload the limit waits, so that one which gives too little back is not repeated at every calm moment.
export const MEMORY_GAP_MS = 4 * 3_600_000;
// Near the crash size it waits less: on 2026-12-31 the tabs held 6.0 GB 47 min after a reload and died 3.4 h after it.
export const NEAR_GAP_MS = 3_600_000;
export const NEAR_GB = 6.5; // 87 % of 7.5 GB, the smallest size at which the process died
/** That wait for the memory `gb`. */
export const memoryGapMs = (gb: number | undefined): number => (gb !== undefined && gb >= NEAR_GB ? NEAR_GAP_MS : MEMORY_GAP_MS);
export const STALE_MS = 3 * 60_000; // three missed notes
const FORGET_MS = 24 * 3_600_000; // the note of a window long closed is removed
const READ_MS = 12_000; // top took over 5 s at a load of 170 (0.6 s else); below the 15 s the reload waits for the memory
const MAX_GB = 32; // the process died at 9.6 GB (2026-12-25): three times that is a misread, not a footprint
const GB_PER: Readonly<Record<string, number>> = { B: 1 / 1024 ** 3, K: 1 / 1024 ** 2, M: 1 / 1024, G: 1 };

export interface TabMemory {
  gb?: number; // footprint of the process that draws the Claude Code tabs; undefined: unreadable
  loaded?: number; // this window's Claude Code tabs with a loaded page; undefined: unreadable
  first: boolean; // no other window should reload for memory before this one
}

/** What a window writes about itself; `win` is the file's name. */
export interface WindowNote {
  win: string;
  ts: number; // epoch ms
  upMs: number; // of its extension host
  loaded: number;
  gb?: number; // only from a local window
}

const plausible = (gb: unknown): number | undefined => (typeof gb === "number" && gb > 0 && gb <= MAX_GB ? gb : undefined);

/** The largest footprint `top -stats pid,mem,command` gives for one of `renderers` (pids, one per line), in GB. */
export function parseTabGb(renderers: string | null, top: string | null): number | undefined {
  const pids = new Set((renderers ?? "").split(/\s+/));
  const sizes = [...(top ?? "").matchAll(/^\s*(\d+)\s+(\d+)([BKMG])[+-]?\s/gm)].filter((m) => pids.has(m[1])).map((m) => Number(m[2]) * GB_PER[m[3]]);
  return plausible(Math.max(0, ...sizes));
}

/** The footprint now, for the VS Code whose main process is `mainPid`. `ps` has only the resident size, 5.7 GB when the footprint was 8.9. */
export async function readTabGb(mainPid: number, run: typeof runTool = runTool): Promise<number | undefined> {
  if (process.platform !== "darwin") return undefined;
  const [renderers, top] = await Promise.all([
    run("pgrep", ["-P", String(mainPid), "-f", "--", "--type=renderer"], READ_MS),
    run("top", ["-l", "1", "-o", "mem", "-stats", "pid,mem,command"], READ_MS),
  ]);
  return parseTabGb(renderers, top);
}

/** A window's note; undefined when it is stale or not one. */
export function parseNote(win: string, text: string, nowMs: number): WindowNote | undefined {
  try {
    const { ts, upMs, loaded, gb } = JSON.parse(text) as Record<string, unknown>;
    if (typeof ts !== "number" || typeof upMs !== "number" || typeof loaded !== "number" || Math.abs(nowMs - ts) > STALE_MS) return undefined;
    return { win, ts, upMs, loaded, gb: plausible(gb) };
  } catch {
    return undefined; // cut short: read while it was written
  }
}

/** Whether no other window that may reload for the memory `gb` holds more loaded tabs than `own`; with as many, the lower key goes first. */
export function goesFirst(own: WindowNote, others: readonly WindowNote[], gb: number | undefined): boolean {
  return !others.some((w) => w.upMs >= memoryGapMs(gb) && (w.loaded > own.loaded || (w.loaded === own.loaded && w.win < own.win)));
}

/** Reads and writes the notes on the computer that shows this window; one call per check. */
export function tabMemoryProbe(
  ctx: Pick<vscode.ExtensionContext, "globalStorageUri">,
  win: string,
  loadedTabs: () => Promise<number | undefined>,
  measure: () => Promise<number | undefined> = () => readTabGb(process.ppid), // a local extension host is a child of VS Code's main process
): () => Promise<TabMemory> {
  const remote = vscode.env.remoteName !== undefined;
  const at = (p: string): vscode.Uri => vscode.Uri.from({ scheme: remote ? "vscode-local" : "file", path: p });
  const { fs: disk } = vscode.workspace;
  const shown: Pick<LocalFs, "readDirectory"> = { readDirectory: (p) => disk.readDirectory(at(p)) };
  let base: string | undefined;

  /** The folder that holds the notes; a remote window that finds none, or one in several homes, cannot tell whose it is. */
  const findBase = async (): Promise<string | undefined> => {
    const storage = ctx.globalStorageUri.path;
    if (!remote) return storage;
    const found = await shownFolders(shown, vscode.env.appName, `User/globalStorage/${path.posix.basename(storage)}`);
    return found.length === 1 ? found[0] : undefined;
  };

  /** The other windows' fresh notes in `dir`; one a day old is removed. */
  const readOthers = async (dir: string): Promise<WindowNote[]> => {
    const files = await shown.readDirectory(dir).then((all) => all.map(([name]) => name), (): string[] => []);
    const notes = await Promise.all(files.filter((f) => f.endsWith(".json") && f !== `${win}.json`).map(async (f) => {
      const text = new TextDecoder().decode(await disk.readFile(at(`${dir}/${f}`)));
      const ts = Number(/"ts":(\d+)/.exec(text)?.[1]);
      if (Date.now() - ts > FORGET_MS) await disk.delete(at(`${dir}/${f}`));
      return parseNote(f.slice(0, -".json".length), text, Date.now());
    }).map((note) => note.catch(() => undefined)));
    return notes.filter((n): n is WindowNote => n !== undefined);
  };

  return async () => {
    base ??= await findBase();
    const dir = base && `${base}/tab-memory`;
    const [measured, loaded, others] = await Promise.all([remote ? undefined : measure(), loadedTabs(), dir ? readOthers(dir) : []]);
    // An unreadable count is written as none: this window will not go, so it must not hold the others back.
    const own: WindowNote = { win, ts: Date.now(), upMs: process.uptime() * 1000, loaded: loaded ?? 0, gb: measured };
    if (dir) await disk.writeFile(at(`${dir}/${win}.json`), new TextEncoder().encode(JSON.stringify(own))).then(undefined, () => undefined);
    const newest = others.filter((n) => n.gb !== undefined).sort((a, b) => b.ts - a.ts)[0];
    const gb = remote ? newest?.gb : measured;
    return { gb, loaded, first: goesFirst(own, others, gb) };
  };
}
