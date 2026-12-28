/**
 * crashReload.ts - reload the window when the renderer that draws its Claude
 * Code tabs dies (claudeSessionMonitor.crashReload, on by default).
 *
 * VS Code gives every Claude Code tab the same webview origin, so the Claude
 * Code tabs of a window, and often of several windows, remote ones included,
 * run in one renderer process, and each keeps its page while hidden. With enough tabs that process
 * fills the 256 MB V8 reserves for compiled code and aborts (v8-oom
 * CALL_AND_RETRY_LAST, v8-oom-code-cage-free-size 0B, over 1 GB of the 4 GB
 * heap cage still free: three crash reports 2026-12-23, 51-93 pages in one
 * heap, one with the scripts of a local and of a Remote-SSH window). Chromium
 * then paints every one of those tabs plain grey, and nothing brings them back: Developer:
 * Reload Webviews only posts new content into the dead frame. The sessions
 * keep running in the extension host; a window reload recreates the tabs, and
 * Claude Code continues an interrupted step (claudeCode.continueAfterReload).
 *
 * So the monitor polls VS Code's Crashpad folders and macOS's own crash reports:
 * once VS Code's crash handler process is gone, no dump is written any more
 * (2026-12-28, tabs grey until a reload by hand). A new report of a renderer
 * of this VS Code (not a DumpWithoutCrashing report, not a child process
 * such as postgres) while this window has a Claude Code tab gives a 20 s
 * notification with a "Not now" button (asks again 10 minutes later), then the
 * reload, once no tab automation runs (at most a minute's wait). Within 10
 * minutes of an automatic reload by any window it asks instead, so a tab that
 * crashes as it loads cannot make the window reload in a loop.
 *
 * shortcut: a window whose tabs run in another, healthy process reloads too. The
 * report names the window that started the process (--vscode-window-config), but
 * nothing tells an extension that id of its own window (measured 2026-12-27);
 * filter by it once VS Code exposes it.
 *
 * The renderer runs on the computer that shows the window. In a remote window
 * this extension runs on the other one, so there it reads the reports through
 * VS Code (vscode-local: the disk of the computer that shows the window).
 */
import { promises as fs } from "fs";
import * as path from "path";
import * as vscode from "vscode";

export const POLL_MS = 10_000;
export const COUNTDOWN_MS = 20_000; // from the notification to the reload
export const SNOOZE_MS = 10 * 60_000; // "Not now"
export const LOOP_GUARD_MS = 10 * 60_000; // after an automatic reload, the next crash asks first
export const SAME_CRASH_MS = 60_000; // the dump and the macOS report of one crash come seconds apart
export const BUSY_WAIT_MS = 60_000; // longest wait for a tab automation to finish
export const BUSY_STEP_MS = 5_000;
export const NOT_NOW = "Not now";
export const RELOAD_NOW = "Reload Window";
export const RELOAD_COMMAND = "workbench.action.reloadWindow";
export const LAST_RELOAD_KEY = "crashReload.lastAutoReload"; // globalState: shared by the windows

const MDMP = 0x504d444d; // "MDMP", little-endian
const STREAM_EXCEPTION = 6;
const STREAM_CRASHPAD_INFO = 0x43500001;
const SYSTEM_REPORT = /^[^.].* Helper \(Renderer\)-.*\.ips$/;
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

/** The parent of the process a macOS crash report (a JSON header line, then the JSON report) is about; undefined when it is cut short. */
export function reportParent(buf: Uint8Array): number | undefined {
  const report = decoder.decode(buf);
  try {
    const { parentPid } = JSON.parse(report.slice(report.indexOf("\n") + 1)) as { parentPid?: unknown };
    return typeof parentPid === "number" ? parentPid : undefined;
  } catch {
    return undefined;
  }
}

/** The Crashpad folders of this VS Code, next to its User folder (globalStorage is User/globalStorage/<extension>). */
export function crashpadDirs(globalStorage: string): string[] {
  const root = path.resolve(globalStorage, "..", "..", "..", "Crashpad");
  return [path.join(root, "completed"), path.join(root, "pending")];
}

/** The folder of macOS's crash reports in the home folder that holds this VS Code's user data. */
export function systemReportDir(userData: string): string {
  return path.resolve(userData, "..", "..", "Logs", "DiagnosticReports");
}

/** Where the crash reports are read: on this computer, or through VS Code on the one that shows a remote window. */
export interface ReportDisk {
  dirs(): Promise<readonly string[]>; // the folders with crash reports; [] when there are none to read
  mainPids(): Promise<readonly number[]>; // the main process of this VS Code (its code.lock)
  list(dir: string): Promise<string[]>; // [] when the folder is missing
  read(file: string): Promise<Uint8Array>;
}

/** The part of vscode.workspace.fs a remote window reads the reports with, by path on the computer that shows it. */
export interface LocalFs {
  stat(path: string): Thenable<{ mtime: number }>;
  readDirectory(path: string): Thenable<[string, unknown][]>;
  readFile(path: string): Thenable<Uint8Array>;
}

/**
 * `sub` in this VS Code's user data folder on the computer that shows a remote
 * window. Nothing tells the extension the home folder there, so it takes each
 * /Users/<name> where it may read that folder (macOS; other homes are closed to it),
 * except /Users/Shared, where any account of that computer could have put one.
 */
export async function shownFolders(fs: Pick<LocalFs, "readDirectory">, appName: string, sub: string): Promise<string[]> {
  const userData = appName.replace(/^Visual Studio /, ""); // "Code", "Code - Insiders"
  const found: string[] = [];
  for (const [user] of await fs.readDirectory("/Users").then((all) => all, (): [string, unknown][] => [])) {
    const dir = `/Users/${user}/Library/Application Support/${userData}/${sub}`;
    if (user !== "Shared" && await fs.readDirectory(dir).then(() => true, () => false)) found.push(dir);
  }
  return found;
}

/** The process id in a code.lock; NaN, which matches none, without one. */
function lockPid(buf: Uint8Array): number {
  return Number.parseInt(decoder.decode(buf), 10);
}

/**
 * The disk of the computer that shows a remote window. A folder is listed
 * again only once it changed: it holds thousands of reports, and the poll
 * crosses the network.
 */
export function shownOnDisk(fs: LocalFs, appName: string): ReportDisk {
  const listed = new Map<string, { mtime: number; names: string[] }>();
  const names = async (dir: string): Promise<string[]> => (await fs.readDirectory(dir)).map(([name]) => name);
  const roots = (): Promise<string[]> => shownFolders(fs, appName, "Crashpad");
  return {
    dirs: async () => (await roots()).flatMap((root) => [`${root}/completed`, `${root}/pending`, systemReportDir(path.dirname(root))]),
    mainPids: async () => Promise.all((await roots()).map(async (root) => lockPid(await fs.readFile(`${path.dirname(root)}/code.lock`).then((b) => b, () => new Uint8Array())))),
    async list(dir) {
      try {
        const { mtime } = await fs.stat(dir);
        const last = listed.get(dir);
        if (last?.mtime === mtime) return last.names;
        const now = await names(dir);
        listed.set(dir, { mtime, names: now });
        return now;
      } catch {
        return [];
      }
    },
    read: async (file) => fs.readFile(file),
  };
}

/** What the crash reload needs from runtime.ts. */
export interface CrashReloadDeps {
  log(msg: string): void;
  busy(): boolean; // a tab wake or a resume sweep runs
  claudeTabs(): number; // this window's Claude Code tabs
}

/** CrashReloadDeps plus the files, the editor and the clocks; activateCrashReload fills them in. */
export interface CrashReloaderDeps extends CrashReloadDeps, ReportDisk {
  version: string; // of the running VS Code
  enabled(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  lastAutoReload(): number; // epoch ms of the last automatic reload by any window; 0: none
  markAutoReload(ms: number): Thenable<void>;
  warn(text: string, button: string): Thenable<string | undefined>;
  reload(): Thenable<unknown>;
}

/** The poll, the countdown and the reload. */
export class CrashReloader {
  private readonly seen = new Set<string>();
  private dirs: readonly string[] = [];
  private lastCrash = -Infinity; // epoch ms
  private pending: string | undefined; // the crash report a reload is owed for
  private snoozedUntil = 0;
  private running = false;
  private disposed = false;
  private interval: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: CrashReloaderDeps) {}

  /** Takes in the reports already there (a crash before this window started is not this window's to mend), then polls. */
  async start(): Promise<void> {
    this.dirs = await this.deps.dirs();
    for (const dir of this.dirs) for (const name of await this.deps.list(dir)) this.seen.add(path.join(dir, name));
    if (this.disposed) return;
    if (this.dirs.length === 0) return this.deps.log("crash reload: off, no folder with crash reports to read");
    this.deps.log(`crash reload: watching ${this.dirs.join(", ")} (${this.seen.size} reports already there)`);
    this.interval = setInterval(() => void this.tick(), POLL_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.interval);
  }

  /** A reload is owed: another CrashReloader would take the report for an old one. */
  busy(): boolean {
    return this.pending !== undefined;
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
    for (const dir of this.dirs) {
      for (const name of await this.deps.list(dir)) {
        const file = path.join(dir, name);
        const system = SYSTEM_REPORT.test(name);
        if (this.seen.has(file) || !(system || name.endsWith(".dmp"))) continue;
        this.seen.add(file);
        const report = await this.deps.read(file).catch(() => new Uint8Array());
        const info = system ? undefined : readDump(report);
        const parent = system ? reportParent(report) : undefined;
        const ours = system ? parent !== undefined && (await this.deps.mainPids()).includes(parent) : isRendererCrash(info, this.deps.version);
        if (!ours || this.deps.now() - this.lastCrash < SAME_CRASH_MS) continue;
        this.lastCrash = this.deps.now();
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

/** This window's crash reports: next to its own storage, or in a remote window on the computer that shows it. */
function reportDisk(ctx: vscode.ExtensionContext): ReportDisk {
  if (vscode.env.remoteName) {
    const at = (p: string): vscode.Uri => vscode.Uri.from({ scheme: "vscode-local", path: p });
    const { fs: disk } = vscode.workspace;
    return shownOnDisk({ stat: (p) => disk.stat(at(p)), readDirectory: (p) => disk.readDirectory(at(p)), readFile: (p) => disk.readFile(at(p)) }, vscode.env.appName);
  }
  const userData = path.resolve(ctx.globalStorageUri.fsPath, "..", "..", "..");
  return {
    dirs: async () => [...crashpadDirs(ctx.globalStorageUri.fsPath), systemReportDir(userData)],
    mainPids: async () => [lockPid(await fs.readFile(path.join(userData, "code.lock")).catch(() => new Uint8Array()))],
    list: (dir) => fs.readdir(dir).catch((): string[] => []),
    read: (file) => fs.readFile(file),
  };
}

/** Starts the poll; it stops with the extension. */
export function activateCrashReload(ctx: vscode.ExtensionContext, deps: CrashReloadDeps): CrashReloader {
  const reloader = new CrashReloader({
    ...deps,
    ...reportDisk(ctx),
    version: vscode.version,
    enabled: () => vscode.workspace.getConfiguration("claudeSessionMonitor").get<boolean>("crashReload", true) !== false,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    lastAutoReload: () => ctx.globalState.get<number>(LAST_RELOAD_KEY, 0),
    markAutoReload: (ms) => ctx.globalState.update(LAST_RELOAD_KEY, ms),
    warn: (text, button) => vscode.window.showWarningMessage(text, button),
    reload: () => vscode.commands.executeCommand(RELOAD_COMMAND),
  });
  void reloader.start().catch((e: unknown) => deps.log(`crash reload: not started: ${e instanceof Error ? e.message : String(e)}`));
  ctx.subscriptions.push(reloader);
  return reloader;
}
