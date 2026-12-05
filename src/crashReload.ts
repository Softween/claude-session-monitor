/**
 * crashReload.ts - reload the window when the renderer that draws its Claude
 * Code tabs dies (claudeSessionMonitor.crashReload, on by default).
 *
 * VS Code gives every Claude Code tab the same webview origin, so all of a
 * window's Claude Code tabs run in one renderer process, and each keeps its
 * page while hidden. With twenty-odd long sessions that process fills V8's
 * 4 GB pointer-compression cage and aborts (v8-oom CALL_AND_RETRY_LAST: four
 * crash reports 2026-12-03..05, 75-79 pages in one heap). Chromium then paints
 * every one of those tabs plain grey, and nothing brings them back: Developer:
 * Reload Webviews only posts new content into the dead frame. The sessions
 * keep running in the extension host; a window reload recreates the tabs, and
 * Claude Code continues an interrupted step (claudeCode.continueAfterReload).
 *
 * So the monitor polls VS Code's Crashpad folders. A new report of a renderer
 * of this VS Code build (not a DumpWithoutCrashing report, not a child process
 * such as postgres) while this window has a Claude Code tab gives a 20 s
 * notification with a "Not now" button (asks again 10 minutes later), then the
 * reload, once no tab automation runs (at most a minute's wait). Within 10
 * minutes of an automatic reload by any window it asks instead, so a tab that
 * crashes as it loads cannot make the window reload in a loop.
 */
import { promises as fs } from "fs";
import * as path from "path";
import * as vscode from "vscode";

export const POLL_MS = 10_000;
export const COUNTDOWN_MS = 20_000; // from the notification to the reload
export const SNOOZE_MS = 10 * 60_000; // "Not now"
export const LOOP_GUARD_MS = 10 * 60_000; // after an automatic reload, the next crash asks first
export const BUSY_WAIT_MS = 60_000; // longest wait for a tab automation to finish
export const BUSY_STEP_MS = 5_000;
export const NOT_NOW = "Not now";
export const RELOAD_NOW = "Reload Window";
export const RELOAD_COMMAND = "workbench.action.reloadWindow";
export const LAST_RELOAD_KEY = "crashReload.lastAutoReload"; // globalState: shared by the windows

const MDMP = 0x504d444d; // "MDMP", little-endian
const STREAM_EXCEPTION = 6;
const STREAM_CRASHPAD_INFO = 0x43500001;
const EXC_SIMULATED = 0x43507378; // crashpad kMachExceptionSimulated: DumpWithoutCrashing, the process lives on
const decoder = new TextDecoder();

/** What a Crashpad minidump says about the process it came from. */
export interface DumpInfo {
  ptype?: string; // "renderer", "gpu-process", ...; absent for a child process such as postgres
  version?: string; // the VS Code version (_version annotation)
  oom?: string; // v8-oom-location, when V8 ran out of memory
  simulated: boolean; // a DumpWithoutCrashing report: the process did not die
}

/** `len` bytes at `off` as UTF-8; a RangeError past the end of the view. */
function text(v: DataView, off: number, len: number): string {
  if (off < 0 || len < 0 || off + len > v.byteLength) throw new RangeError("past the end of the dump");
  return decoder.decode(new Uint8Array(v.buffer, v.byteOffset + off, len));
}

/** Process-level simple annotations and the module annotation objects Chromium keeps its crash keys in. */
function readCrashpadInfo(v: DataView, rva: number, ann: Map<string, string>): void {
  const u32 = (o: number): number => v.getUint32(o, true);
  const str = (r: number): string => text(v, r + 4, u32(r)); // MINIDUMP_UTF8_STRING
  const dict = (r: number): void => {
    for (let k = 0, n = r ? u32(r) : 0; k < n; k++) ann.set(str(u32(r + 4 + k * 8)), str(u32(r + 8 + k * 8)));
  };
  dict(u32(rva + 40)); // MinidumpCrashpadInfo: version, report id, client id, simple_annotations {size, rva}, module_list {size, rva}
  const list = u32(rva + 48);
  for (let m = 0, n = list ? u32(list) : 0; m < n; m++) {
    const info = u32(list + 4 + m * 12 + 8); // link: module index, location {size, rva}
    dict(u32(info + 16)); // MinidumpModuleCrashpadInfo: version, list_annotations, simple_annotations, annotation_objects
    const objs = u32(info + 24);
    for (let k = 0, c = objs ? u32(objs) : 0; k < c; k++) {
      const entry = objs + 4 + k * 12; // name rva, type, reserved, value rva (a length-prefixed byte array)
      const value = u32(entry + 8);
      ann.set(str(u32(entry)), text(v, value + 4, u32(value)));
    }
  }
}

/** The annotations and exception code of a minidump; undefined when it is not one or is cut short. */
export function readDump(buf: Uint8Array): DumpInfo | undefined {
  try {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const u32 = (o: number): number => v.getUint32(o, true);
    if (buf.byteLength < 32 || u32(0) !== MDMP) return undefined;
    const ann = new Map<string, string>();
    let code: number | undefined;
    for (let i = 0, n = u32(8), dir = u32(12); i < n; i++) {
      const type = u32(dir + i * 12);
      const rva = u32(dir + i * 12 + 8);
      if (type === STREAM_EXCEPTION) code = u32(rva + 8);
      else if (type === STREAM_CRASHPAD_INFO) readCrashpadInfo(v, rva, ann);
    }
    return { ptype: ann.get("ptype"), version: ann.get("_version"), oom: ann.get("v8-oom-location"), simulated: code === EXC_SIMULATED };
  } catch {
    return undefined; // a field points past the end
  }
}

/** A real crash of a renderer of this VS Code build: whatever it drew is grey now. */
export function isRendererCrash(d: DumpInfo | undefined, version: string): boolean {
  return d !== undefined && d.ptype === "renderer" && d.version === version && !d.simulated;
}

/** The Crashpad folders of this VS Code, next to its User folder (globalStorage is User/globalStorage/<extension>). */
export function crashpadDirs(globalStorage: string): string[] {
  const root = path.resolve(globalStorage, "..", "..", "..", "Crashpad");
  return [path.join(root, "completed"), path.join(root, "pending")];
}

/** What the crash reload needs from extension.ts. */
export interface CrashReloadDeps {
  log(msg: string): void;
  busy(): boolean; // a tab wake or a resume sweep runs
  claudeTabs(): number; // this window's Claude Code tabs
}

/** CrashReloadDeps plus the files, the editor and the clocks; activateCrashReload fills them in. */
export interface CrashReloaderDeps extends CrashReloadDeps {
  dirs: readonly string[];
  version: string; // of the running VS Code
  enabled(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  list(dir: string): Promise<string[]>; // [] when the folder is missing
  read(file: string): Promise<Uint8Array>;
  lastAutoReload(): number; // epoch ms of the last automatic reload by any window; 0: none
  markAutoReload(ms: number): Thenable<void>;
  warn(text: string, button: string): Thenable<string | undefined>;
  reload(): Thenable<unknown>;
}

/** The poll, the countdown and the reload. */
export class CrashReloader {
  private readonly seen = new Set<string>();
  private pending: string | undefined; // the crash report a reload is owed for
  private snoozedUntil = 0;
  private running = false;
  private disposed = false;
  private interval: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: CrashReloaderDeps) {}

  /** Takes in the reports already there (a crash before this window started is not this window's to mend), then polls. */
  async start(): Promise<void> {
    for (const dir of this.deps.dirs) for (const name of await this.deps.list(dir)) this.seen.add(path.join(dir, name));
    if (this.disposed) return;
    this.deps.log(`crash reload: watching ${this.deps.dirs.join(", ")} (${this.seen.size} reports already there)`);
    this.interval = setInterval(() => void this.tick(), POLL_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.interval);
  }

  /** One look at the folders; a renderer crash, or one still owed after "Not now", leads to the reload. */
  async tick(): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      this.pending = (await this.newCrash()) ?? this.pending;
      if (this.pending && this.deps.now() >= this.snoozedUntil) await this.mend(this.pending);
    } catch (e: unknown) {
      this.deps.log(`crash reload: check failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  }

  /** The last renderer crash among the reports that appeared since the previous look. */
  private async newCrash(): Promise<string | undefined> {
    let found: string | undefined;
    for (const dir of this.deps.dirs) {
      for (const name of await this.deps.list(dir)) {
        const file = path.join(dir, name);
        if (this.seen.has(file) || !name.endsWith(".dmp")) continue;
        this.seen.add(file);
        const info = readDump(await this.deps.read(file).catch(() => new Uint8Array()));
        if (!isRendererCrash(info, this.deps.version)) continue;
        this.deps.log(`crash reload: renderer crash report ${name}${info?.oom ? ` (V8 out of memory at ${info.oom})` : ""}`);
        found = name;
      }
    }
    return found;
  }

  /** The reload a renderer crash calls for, or the reason it does not happen now. */
  private async mend(report: string): Promise<void> {
    if (!this.deps.enabled()) return this.settle(`crash reload: off (claudeSessionMonitor.crashReload), ${report} left as is`);
    if (this.deps.claudeTabs() === 0) return this.settle(`crash reload: no Claude Code tab in this window, ${report} left as is`);
    if (this.deps.now() - this.deps.lastAutoReload() < LOOP_GUARD_MS) return this.ask(report);
    this.deps.log(`crash reload: reloading in ${COUNTDOWN_MS / 1000} s unless "${NOT_NOW}" (${report})`);
    const text = `Agent Session Monitor: the process that draws the Claude Code tabs crashed, so they are blank. This window reloads in ${COUNTDOWN_MS / 1000} s to bring them back; Claude Code continues interrupted steps.`;
    let snoozed = false;
    void Promise.resolve(this.deps.warn(text, NOT_NOW)).then((choice) => (snoozed ||= choice === NOT_NOW), () => undefined);
    await this.deps.sleep(COUNTDOWN_MS);
    for (let waited = 0; !snoozed && this.deps.busy() && waited < BUSY_WAIT_MS; waited += BUSY_STEP_MS) await this.deps.sleep(BUSY_STEP_MS);
    if (this.disposed) return;
    if (snoozed) return this.snooze();
    this.pending = undefined;
    await this.deps.markAutoReload(this.deps.now());
    this.deps.log(`crash reload: reloading window (${report}, ${this.deps.claudeTabs()} Claude Code tabs)`);
    await this.deps.reload();
  }

  /** Soon after an automatic reload the user decides, so a tab that crashes as it loads does not loop. */
  private ask(report: string): void {
    this.settle(`crash reload: crash within ${LOOP_GUARD_MS / 60_000} min of an automatic reload, asking first (${report})`);
    const text = "Agent Session Monitor: the Claude Code tabs crashed again soon after an automatic reload, so they are blank. Reload this window?";
    void Promise.resolve(this.deps.warn(text, RELOAD_NOW)).then((choice) => {
      if (choice !== RELOAD_NOW || this.disposed) return;
      this.deps.log(`crash reload: reloading window on request (${report})`);
      void this.deps.reload();
    }, () => undefined);
  }

  private snooze(): void {
    this.snoozedUntil = this.deps.now() + SNOOZE_MS;
    this.deps.log(`crash reload: not now, asking again in ${SNOOZE_MS / 60_000} min`);
  }

  private settle(msg: string): void {
    this.pending = undefined;
    this.deps.log(msg);
  }
}

/** Starts the poll; it stops with the extension. */
export function activateCrashReload(ctx: vscode.ExtensionContext, deps: CrashReloadDeps): CrashReloader {
  const reloader = new CrashReloader({
    ...deps,
    dirs: crashpadDirs(ctx.globalStorageUri.fsPath),
    version: vscode.version,
    enabled: () => vscode.workspace.getConfiguration("claudeSessionMonitor").get<boolean>("crashReload", true) !== false,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    list: (dir) => fs.readdir(dir).catch((): string[] => []),
    read: (file) => fs.readFile(file),
    lastAutoReload: () => ctx.globalState.get<number>(LAST_RELOAD_KEY, 0),
    markAutoReload: (ms) => ctx.globalState.update(LAST_RELOAD_KEY, ms),
    warn: (text, button) => vscode.window.showWarningMessage(text, button),
    reload: () => vscode.commands.executeCommand(RELOAD_COMMAND),
  });
  void reloader.start();
  ctx.subscriptions.push(reloader);
  return reloader;
}
