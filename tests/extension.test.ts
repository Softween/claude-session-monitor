import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from "vitest";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TabInputText, TabInputWebview, env as vscodeEnv, window as vscodeWindow, workspace as vscodeWorkspace } from "vscode";

// Isolate the extension from the real home: core derives its dirs from os.homedir().
// One folder per run: every test empties it, so a second run at the same time would delete this one's files.
const HOME = vi.hoisted(() => `/tmp/csm-ext-test-${process.pid}`);

const rec = vi.hoisted(() => ({
  commands: new Map<string, (...a: any[]) => any>(),
  registered: [] as string[], // every command registration, a second one for the same id too
  config: new Map<string, unknown>(),
  globals: new Map<string, unknown>(), // user (global) setting values, as inspect() reports them (the remote.* settings)
  configListeners: [] as Array<(event: any) => void>,
  executeCalls: [] as Array<{ id: string; args: any[] }>,
  warningMessages: [] as any[][],
  treeViews: [] as any[],
  webviews: [] as any[],
  statusBars: [] as any[],
  spawns: [] as any[],
  terminals: [] as any[],
  closeListeners: [] as Array<(terminal: any) => void>,
  bridgeDeps: null as any, // the remote bridge's deps, captured by the pass-through mock below
  reloadDeps: null as any, // the daily reload's, the same way
  execFileImpl: null as null | ((args: any[]) => boolean), // returns true when it handled the call
  spawnImpl: null as null | ((args: any[]) => any), // returns the child when it handled the call
  statusMessages: [] as string[],
  execFiles: [] as any[][], // every execFile call, handled or not
  infoMessages: [] as string[],
  outputChannels: [] as Array<{ name: string; lines: string[] }>,
  customEditors: [] as string[], // registered custom editor view types (the restart guard's)
  // The Claude Code extension the automation gate checks (automationGate.ts): installed, running, with its commands.
  claudeCode: { version: "2.1.327", active: true } as { version: string; active: boolean } | null,
  claudeCommands: ["claude-vscode.editor.open", "claude-vscode.focus"] as string[],
  extensionListeners: [] as Array<() => void>,
  windowListeners: [] as Array<() => void>, // onDidChangeWindowState
  loads: [] as Array<{ build: any; api: any }>, // what the loader loaded
  active: undefined as any, // the runtime it activated, as the loader sees it
  kept: undefined as any, // what the loader hands to the next build
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => HOME, userInfo: () => ({ username: "tester" }) };
});

// No real process spawns (keychain / ps / osascript).
vi.mock("child_process", async () => {
  const { EventEmitter } = await import("events");
  const { PassThrough } = await import("stream");
  return {
    execFile: (...args: any[]) => {
      args[0] = String(args[0]).replace(/^\/(usr\/)?s?bin\//, ""); // system tools run by full path; the tests name them
      rec.execFiles.push(args);
      const cb = args[args.length - 1];
      if (rec.execFileImpl?.(args)) return { on() {} } as any;
      if (typeof cb === "function") cb(new Error("mocked"), "", "");
      return { on() {} } as any;
    },
    spawnSync: () => ({ status: 1, stdout: "", stderr: "" }), // nothing found
    spawn: (...args: any[]) => {
      rec.spawns.push(args);
      const custom = rec.spawnImpl?.(args);
      if (custom) return custom;
      const proc: any = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = vi.fn();
      proc.unref = vi.fn();
      queueMicrotask(() => {
        const error: NodeJS.ErrnoException = new Error(`spawn ${String(args[0])} ENOENT`);
        error.code = "ENOENT";
        proc.emit("error", error);
      });
      return proc;
    },
  };
});

// No real fs watchers: each fs.watch call is recorded (watched dir + listener) and a test fires it.
// Every write still runs, and is recorded with its path arguments in `writes` (observer mode asserts there is none).
const watchRec = vi.hoisted(() => ({ watchers: [] as Array<{ dir: string; fire: (event: string, name: string | null) => void }>, writes: [] as string[] }));
vi.mock("fs", async (orig) => {
  const real = await orig<typeof import("fs")>();
  const { O_WRONLY, O_RDWR, O_CREAT, O_APPEND, O_TRUNC } = real.constants;
  const writing = (flags: unknown): boolean =>
    typeof flags === "number" ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_APPEND | O_TRUNC)) !== 0 : typeof flags === "string" && !/^(r|rs|sr)$/.test(flags);
  const note = (name: string, args: unknown[]): void => {
    watchRec.writes.push(`${name} ${args.filter((a) => typeof a === "string").join(" ")}`);
  };
  const recorded = (name: string, fn: (...a: any[]) => any) => (...args: any[]) => {
    note(name, args);
    return fn(...args);
  };
  const promises: any = { ...real.promises };
  const writers: any = {};
  for (const name of ["writeFile", "appendFile", "rename", "unlink", "rm", "rmdir", "mkdir", "chmod", "copyFile", "symlink", "link", "truncate", "utimes", "cp"]) {
    const sync = `${name}Sync`;
    if (typeof (real as any)[sync] === "function") writers[sync] = recorded(sync, (real as any)[sync]);
    if (typeof (real as any)[name] === "function") writers[name] = recorded(name, (real as any)[name]);
    if (typeof (real.promises as any)[name] === "function") promises[name] = recorded(`promises.${name}`, (real.promises as any)[name].bind(real.promises));
  }
  // Reads through fs.promises settle in a microtask (the sync call underneath), so a test that
  // awaits a refresh, or advances fake timers asynchronously, sees the refresh finish.
  for (const name of ["readdir", "stat", "readFile"]) {
    const sync = (real as any)[`${name}Sync`];
    promises[name] = async (...args: any[]) => sync(...args);
  }
  promises.open = (p: any, flags?: any, ...rest: any[]) => {
    if (writing(flags)) note("promises.open", [p]);
    return real.promises.open(p, flags, ...rest);
  };
  return {
    ...real,
    ...writers,
    promises,
    openSync: (p: any, flags?: any, ...rest: any[]) => {
      if (writing(flags)) note("openSync", [p]);
      return real.openSync(p, flags, ...rest);
    },
    watch: (dir: string, ...rest: any[]) => {
      const listener = rest[rest.length - 1];
      const watcher = { on: () => watcher, close() {} };
      watchRec.watchers.push({ dir: String(dir), fire: (event, name) => listener(event, name) });
      return watcher;
    },
  };
});

vi.mock("vscode", () => {
  class EventEmitter {
    private ls: any[] = [];
    event = (l: any) => {
      this.ls.push(l);
      return { dispose() {} };
    };
    fire(e?: any) {
      for (const l of this.ls) l(e);
    }
  }
  class TreeItem {
    description: any;
    tooltip: any;
    iconPath: any;
    contextValue: any;
    command: any;
    constructor(
      public label: any,
      public collapsibleState?: any,
    ) {}
  }
  class ThemeIcon {
    constructor(
      public id: string,
      public color?: any,
    ) {}
  }
  class TabInputText {
    constructor(public uri: { path: string }) {}
  }
  class TabInputWebview {
    constructor(public viewType: string) {}
  }
  class ThemeColor {
    constructor(public id: string) {}
  }
  return {
    EventEmitter,
    TreeItem,
    ThemeIcon,
    ThemeColor,
    TabInputText,
    TabInputWebview,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Window: 10 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: {
      file: (p: string) => ({ fsPath: p, toString: () => p }),
      joinPath: (base: { path: string }, name: string) => ({ path: `${base.path}/${name}` }),
      from: (parts: unknown) => parts,
    },
    window: {
      createTreeView: (id: string) => {
        const tv: any = { id, badge: undefined, message: undefined, dispose() {} };
        rec.treeViews.push(tv);
        return tv;
      },
      registerWebviewViewProvider: (id: string, p: any) => {
        const registered = { id, p };
        rec.webviews.push(registered);
        return { dispose: () => void (rec.webviews = rec.webviews.filter((w) => w !== registered)) };
      },
      registerCustomEditorProvider: (viewType: string) => {
        rec.customEditors.push(viewType);
        return { dispose() {} };
      },
      createOutputChannel: (name: string) => {
        const channel = { name, lines: [] as string[], info: (line: string) => channel.lines.push(line), dispose() {} };
        rec.outputChannels.push(channel);
        return channel;
      },
      createStatusBarItem: () => {
        const s: any = { text: "", tooltip: "", command: "", backgroundColor: undefined, show() {}, dispose() {} };
        rec.statusBars.push(s);
        return s;
      },
      createTerminal: (options: any) => {
        const terminal = {
          options,
          name: options.name,
          shown: false,
          exitStatus: undefined as unknown,
          // Above the macOS pid range, so no real process can carry it.
          processId: Promise.resolve(990001 + rec.terminals.length),
          sent: [] as string[],
          show() {
            terminal.shown = true;
          },
          sendText(text: string) {
            terminal.sent.push(text);
          },
        };
        rec.terminals.push(terminal);
        return terminal;
      },
      get terminals() {
        return rec.terminals;
      },
      onDidCloseTerminal: (listener: (terminal: any) => void) => {
        rec.closeListeners.push(listener);
        return { dispose() {} };
      },
      withProgress: (_options: unknown, task: () => unknown) => task(),
      showInformationMessage: (msg: unknown) => {
        rec.infoMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showWarningMessage: (...args: any[]) => {
        rec.warningMessages.push(args);
        return Promise.resolve(undefined);
      },
      showErrorMessage: () => Promise.resolve(undefined),
      setStatusBarMessage: (text: string) => {
        rec.statusMessages.push(text);
        return { dispose() {} };
      },
      showTextDocument: () => Promise.resolve(undefined),
      tabGroups: { all: [], activeTabGroup: { activeTab: undefined }, onDidChangeTabs: () => ({ dispose() {} }), onDidChangeTabGroups: () => ({ dispose() {} }) },
      state: { focused: true },
      activeTextEditor: undefined as unknown,
      onDidChangeWindowState: (listener: () => void) => {
        rec.windowListeners.push(listener);
        return { dispose() {} };
      },
    },
    env: { remoteName: undefined as string | undefined },
    workspace: {
      getConfiguration: () => ({
        get: (key: string, def: any) => (rec.config.has(key) ? rec.config.get(key) : def),
        inspect: (key: string) => (rec.globals.has(key) ? { globalValue: rec.globals.get(key) } : undefined),
      }),
      workspaceFolders: undefined,
      openTextDocument: () => Promise.resolve({}),
      textDocuments: [],
      fs: { readDirectory: async () => [], readFile: async () => new Uint8Array(), writeFile: async () => undefined },
      onDidChangeConfiguration: (listener: any) => {
        rec.configListeners.push(listener);
        return {
          dispose() {
            const i = rec.configListeners.indexOf(listener);
            if (i >= 0) rec.configListeners.splice(i, 1);
          },
        };
      },
      onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
    },
    debug: {
      registerDebugAdapterDescriptorFactory: () => ({ dispose() {} }),
      onDidStartDebugSession: () => ({ dispose() {} }),
      onDidTerminateDebugSession: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id: string, fn: any) => {
        rec.commands.set(id, fn);
        rec.registered.push(id);
        return { dispose() {} };
      },
      executeCommand: (id: string, ...args: any[]) => {
        rec.executeCalls.push({ id, args });
        return Promise.resolve(undefined);
      },
      getCommands: () => Promise.resolve([...rec.claudeCommands, ...rec.commands.keys()]),
    },
    extensions: {
      all: [],
      getExtension: (id: string) =>
        id === "anthropic.claude-code" && rec.claudeCode ? { id, isActive: rec.claudeCode.active, packageJSON: { version: rec.claudeCode.version } } : undefined,
      onDidChange: (listener: () => void) => {
        rec.extensionListeners.push(listener);
        return {
          dispose() {
            const i = rec.extensionListeners.indexOf(listener);
            if (i >= 0) rec.extensionListeners.splice(i, 1);
          },
        };
      },
    },
  };
});

// The loader (extension.ts) reads the built runtime beside it; here it gets the runtime's source, over the same vscode mock.
vi.mock("../src/loadRuntime", async (orig) => {
  const runtime = await import("../src/runtime");
  return {
    ...(await orig<typeof import("../src/loadRuntime")>()),
    embeddedBuild: (version: string) => ({ id: "embedded", version, file: "runtime.js", source: "", installedMs: 0 }),
    loadRuntime: (build: unknown, api: unknown) => {
      rec.loads.push({ build, api });
      return { activate: (ctx: any, loader: any) => ((rec.kept = loader.kept), (rec.active = runtime.activate(ctx, loader))) };
    },
  };
});

// Pass-through: records the bridge's deps so a test can run a remote command.
vi.mock("../src/remoteBridge", async (orig) => {
  const real = await orig<typeof import("../src/remoteBridge")>();
  return {
    ...real,
    registerRemoteBridge: (ctx: any, deps: any) => {
      rec.bridgeDeps = deps;
      return real.registerRemoteBridge(ctx, deps);
    },
  };
});

vi.mock("../src/dailyReload", async (orig) => {
  const real = await orig<typeof import("../src/dailyReload")>();
  return { ...real, activateDailyReload: (ctx: any, deps: any) => ((rec.reloadDeps = deps), real.activateDailyReload(ctx, deps)) };
});

(globalThis as any).fetch = vi.fn(() => Promise.reject(new Error("mocked")));

import * as ext from "../src/extension";
import { tokenFingerprint } from "../src/capture";
import { keeperWaiting } from "../src/cliVault";
import { ContinuityServer, storageKey } from "../src/continuity";
import { TabWaker } from "../src/wakeTabs";
import { fmtClock } from "../src/closingBuckets";
import { SessionCollector } from "../src/sessionCollector";
import { CodexAppServerClient, mapCodexThreads } from "../src/providers/codex";

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(`${HOME}/.claude/projects`, { recursive: true });
  rec.config.clear();
  rec.config.set("enableCodex", false);
  rec.config.set("restartGuard", false); // the guard's tab flow has its own tests (restartGuard.test.ts)
});
afterAll(() => {
  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function mkCtx(state = new Map<string, unknown>()): any {
  return {
    subscriptions: [],
    state,
    globalStorageUri: { path: "/storage" },
    globalState: {
      get: (k: string, def?: unknown) => (state.has(k) ? state.get(k) : def),
      update: (k: string, v: unknown) => {
        state.set(k, v);
        return Promise.resolve();
      },
    },
    secrets: {
      get: () => Promise.resolve(undefined),
      store: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      onDidChange: () => ({ dispose() {} }),
    },
  };
}

/** A resolved webview view as VS Code passes it: visible, with a visibility event (viewPost.ts), around `webview`. */
function webviewView(webview: Record<string, unknown>): any {
  const view = {
    visible: true,
    listeners: [] as Array<() => void>,
    onDidChangeVisibility: (listener: () => void) => {
      view.listeners.push(listener);
      return { dispose() {} };
    },
    onDidDispose: () => ({ dispose() {} }),
    webview,
  };
  return view;
}

/** Hides or shows a view from webviewView() the way VS Code does: `visible` changes, then the event fires. */
function setVisible(view: any, visible: boolean): void {
  view.visible = visible;
  for (const listener of view.listeners) listener();
}

function disposeCtx(ctx: any): void {
  for (const d of ctx?.subscriptions ?? []) {
    try {
      d.dispose?.();
    } catch {
      /* ignore */
    }
  }
}

function fireConfigurationChange(...keys: string[]): void {
  const changed = new Set(keys);
  for (const listener of [...rec.configListeners]) {
    listener({ affectsConfiguration: (key: string) => changed.has(key) });
  }
}

async function settleAsync(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

let lastCtx: any;
afterEach(() => {
  disposeCtx(lastCtx);
  rec.commands.clear();
  rec.config.clear();
  rec.globals.clear();
  rec.configListeners.length = 0;
  rec.registered.length = 0;
  rec.executeCalls.length = 0;
  rec.warningMessages.length = 0;
  rec.treeViews.length = 0;
  rec.webviews.length = 0;
  rec.loads.length = 0;
  rec.statusBars.length = 0;
  rec.spawns.length = 0;
  // Close every terminal, so the module-level resume registry forgets them.
  for (const terminal of rec.terminals) for (const listener of rec.closeListeners) listener(terminal);
  rec.closeListeners.length = 0;
  rec.bridgeDeps = null;
  rec.terminals.length = 0;
  rec.execFileImpl = null;
  rec.spawnImpl = null;
  rec.statusMessages.length = 0;
  rec.execFiles.length = 0;
  rec.infoMessages.length = 0;
  rec.outputChannels.length = 0;
  rec.customEditors.length = 0;
  watchRec.writes.length = 0;
  rec.claudeCode = { version: "2.1.327", active: true };
  rec.claudeCommands = ["claude-vscode.editor.open", "claude-vscode.focus"];
  rec.extensionListeners.length = 0;
  rec.windowListeners.length = 0;
  keeperWaiting.clear(); // module-level: one test's claude-switch keeper state must not leak into the next
  lastCtx = undefined;
  vi.useRealTimers();
});

const REQUIRED_COMMANDS = [
  "refresh",
  "focus",
  "toggleWorkspaceOnly",
  "toggleNeedsYouOnly",
  "toggleProvider",
  "clearEnded",
  "removeSession",
  "dumpTabs",
  "stopResumeAll",
  "resumeAll",
  "setModelAll",
  "setEffortAll",
  "openTranscript",
  "openSession",
  "resumeSession",
  "focusNextNeedsYou",
  "copySessionId",
  "revealCwd",
  "killProcess",
  "refreshUsage",
  "forgetOtherAccounts",
];

/** Session `sid` stopped by the 5-hour limit: Claude Code's 429 error entry is the newest one of its transcript. It names no reset, so the gauge's decides. */
function stopAtLimit(sid: string, text = "You've hit your 5-hour limit"): void {
  const now = Date.now() / 1000;
  const dir = `${HOME}/.claude/projects/-repo`;
  const mon = `${HOME}/.claude/session-monitor`;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(mon, { recursive: true });
  const tx = `${dir}/${sid}.jsonl`;
  const entry = {
    type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, entrypoint: "claude-vscode", cwd: "/repo",
    message: { content: [{ type: "text", text }], stop_reason: "stop_sequence" },
    timestamp: new Date((now - 20) * 1000).toISOString(),
  };
  fs.appendFileSync(tx, JSON.stringify(entry) + "\n");
  fs.writeFileSync(`${mon}/${sid}.json`, JSON.stringify({ session_id: sid, provider: "claude", state: "idle", ts: now - 35, cwd: "/repo", transcript_path: tx }));
  for (const file of [tx, `${mon}/${sid}.json`]) fs.utimesSync(file, now, now); // the test clock may be another year
}

describe("commands", () => {
  it.each([["a normal window", 1], ["an Extension Development Host", 2]])("has one handler for every contributed command in %s", (_where, mode) => {
    const pkg = JSON.parse(fs.readFileSync(`${process.cwd()}/package.json`, "utf8"));
    const contributed: string[] = pkg.contributes.commands.map((c: { command: string }) => c.command);
    lastCtx = mkCtx();
    lastCtx.extensionMode = mode;
    ext.activate(lastCtx);
    // openSession is for keybindings and other extensions: it has no palette entry.
    expect([...rec.registered].sort()).toEqual([...contributed, "claudeSessionMonitor.openSession"].sort());
  });
});

describe("golden panel payloads", () => {
  const now = Date.parse("2026-06-15T12:00:00Z") / 1000;
  const monitor = `${HOME}/.claude/session-monitor`;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
  });

  // Use the same refresh and visible views as a window. Observer mode keeps the
  // input files read-only and skips background usage requests.
  async function snapshotPanels(): Promise<void> {
    lastCtx = mkCtx();
    lastCtx.extensionMode = 2; // ExtensionMode.Development in the fake host
    lastCtx.workspaceState = mkCtx().globalState;
    ext.activate(lastCtx);
    const updates = new Map<string, unknown>();
    for (const { id, p } of rec.webviews) {
      p.resolveWebviewView(webviewView({
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: (message: { type: string }) => {
          // The Burn and Works tabs have their own messages. Capture the full
          // JSON of each panel's update as received on the other end.
          if (message.type === "update") updates.set(id, JSON.parse(JSON.stringify(message)));
        },
      }));
    }
    await rec.commands.get("claudeSessionMonitor.refresh")!();
    expect(updates.size).toBe(2);
    expect(updates.get("claudeSessionMonitor.view")).toMatchSnapshot("sessions");
    expect(updates.get("claudeSessionMonitor.limits")).toMatchSnapshot("limits");
  }

  it("shows busy, idle, waiting, moved and limited sessions across machines", async () => {
    stopAtLimit("limited");
    stopAtLimit("moved");
    const rescued = `${HOME}/.claude/state/relay/rescued`;
    fs.mkdirSync(rescued, { recursive: true });
    fs.writeFileSync(`${rescued}/moved.json`, JSON.stringify({ ts: now - 10, to_name: "New tab" }));
    for (const [id, state, age] of [["busy", "working", 5], ["idle", "idle", 70], ["waiting", "waiting", 45]] as const) {
      const hook = { session_id: id, provider: "claude", state, ts: now - age, cwd: "/garden", prompt: `Garden ${id}` };
      fs.writeFileSync(`${monitor}/${id}.json`, JSON.stringify(hook));
    }
    rec.config.set("projects", [{ name: "garden", patterns: ["garden"] }]);
    const peers = `${HOME}/.claude/state/macpair`;
    fs.mkdirSync(peers, { recursive: true });
    fs.writeFileSync(`${peers}/peer.json`, JSON.stringify({
      v: 2, machine: "north", label: "north", other_label: "south", ts: now,
      sessions: [{ sid: "orchard", name: "Orchard map", status: "busy", cwd: "/orchard" }],
    }));
    fs.writeFileSync(`${monitor}/limits.json`, JSON.stringify({
      ts: now - 15, model: "sample", fh: 100, fh_reset: now + 1800, sd: 42, sd_reset: now + 86400,
    }));
    await snapshotPanels();
  });

  it("shows empty panels with no data", snapshotPanels);
});

describe("extension activate()", () => {
  it("creates private monitor dirs on a fresh activation without an automatic tab dump", () => {
    vi.useFakeTimers();
    const claudeDir = `${HOME}/.claude/session-monitor`;
    const codexDir = `${HOME}/.codex/session-monitor`;
    expect(fs.existsSync(claudeDir)).toBe(false);
    expect(fs.existsSync(codexDir)).toBe(false);

    lastCtx = mkCtx();
    ext.activate(lastCtx);

    expect(fs.statSync(claudeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(codexDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(`${claudeDir}/tabs-debug.json`)).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(fs.existsSync(`${claudeDir}/tabs-debug.json`)).toBe(false);
  });

  it("writes an explicit tab dump as a private 0600 file", () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const file = `${HOME}/.claude/session-monitor/tabs-debug.json`;
    expect(fs.existsSync(file)).toBe(false);

    rec.commands.get("claudeSessionMonitor.dumpTabs")!();

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ groups: [] });
  });

  it("silently seeds a working session that was already stale at startup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T00:00:00Z"));
    const monitorDir = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(monitorDir, { recursive: true });
    fs.writeFileSync(
      `${monitorDir}/stale-at-start.json`,
      JSON.stringify({
        session_id: "stale-at-start",
        provider: "claude",
        state: "working",
        event: "UserPromptSubmit",
        ts: Date.now() / 1000 - 10 * 60,
        cwd: "/workspace",
      }),
    );

    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(5000);

    expect(
      rec.warningMessages.some((args) => String(args[0]).includes("Possibly stuck")),
    ).toBe(false);
  });

  it("wires the tree, webview, status bar and all commands without throwing", () => {
    lastCtx = mkCtx();
    expect(() => ext.activate(lastCtx)).not.toThrow();
    const ids = [...rec.commands.keys()];
    for (const c of REQUIRED_COMMANDS) {
      expect(ids).toContain(`claudeSessionMonitor.${c}`);
    }
    expect(rec.treeViews).toHaveLength(0); // the sessions list is a webview table now
    expect(rec.webviews.map((w) => w.id)).toEqual(["claudeSessionMonitor.view", "claudeSessionMonitor.limits"]); // by the loader, once each
    expect(rec.loads.map((l) => l.build.id)).toEqual(["embedded"]); // the installed one, once
    expect(rec.loads[0].api.commands.registerCommand).toBeTypeOf("function");
    expect(rec.statusBars).toHaveLength(1);
    expect(rec.spawns).toHaveLength(0);
  });

  it("refresh and openSession run without throwing on an empty home", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await expect(rec.commands.get("claudeSessionMonitor.refresh")!()).resolves.toBeUndefined();
    await rec.commands.get("claudeSessionMonitor.openSession")!({
      key: "claude:s",
      provider: "claude",
      title: "x",
      sessionId: "s",
      bucket: "working",
      sub: "working",
      capabilities: {
        focus: true,
        transcript: true,
        resume: true,
        kill: false,
        bulkInput: true,
      },
      transcriptPath: `${HOME}/x.jsonl`,
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: ["x"],
    });
    expect(rec.statusBars[0].text).toContain("$(pulse)");
  });

  it("openSession shows the terminal that hosts a session with no editor tab", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    // A remote new session runs `claude --session-id` as the terminal's own shell:
    // the terminal's pid is the session's pid and no editor tab carries its title.
    const terminal = {
      name: "Claude · REPOS",
      shown: false,
      exitStatus: undefined,
      processId: Promise.resolve(990777),
      sent: [] as string[],
      show() {
        terminal.shown = true;
      },
      sendText() {},
    };
    rec.terminals.push(terminal);
    await rec.commands.get("claudeSessionMonitor.openSession")!({
      key: "claude:terminal-session",
      provider: "claude",
      title: "Listing count gap",
      sessionId: "terminal-session",
      pid: 990777,
      bucket: "attention",
      sub: "your turn",
      capabilities: { focus: true, transcript: true, resume: true, kill: true, bulkInput: true },
      transcriptPath: `${HOME}/terminal-session.jsonl`,
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: ["Listing count gap"],
    });
    await vi.waitFor(() => expect(terminal.shown).toBe(true));
    const record = JSON.parse(fs.readFileSync(`${HOME}/.claude/session-monitor/tabs-debug.json`, "utf8"));
    expect(record.terminalLookup.via).toBe("match");
  });

  it("openSession shows a Cockpit-hosted session through the cockpit command line only", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    rec.executeCalls.length = 0;
    const sid = "11111111-2222-4333-8444-555555555555";
    await rec.commands.get("claudeSessionMonitor.openSession")!({
      key: `claude:${sid}`,
      provider: "claude",
      host: "cockpit",
      title: "Hosted in the panel",
      sessionId: sid,
      bucket: "attention",
      sub: "hibernated",
      capabilities: { focus: true, transcript: false, resume: false, kill: false, bulkInput: false },
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: ["Hosted in the panel"],
    });
    // The mocked execFile fails, so the user gets the short message and nothing else runs.
    await vi.waitFor(() => expect(rec.warningMessages.some((w) => String(w[0]).startsWith("Cockpit"))).toBe(true));
    const focus = rec.execFiles.filter((a) => Array.isArray(a[1]) && a[1][0] === "focus");
    expect(focus.map((a) => [a[0], a[1]])).toEqual([["cockpit", ["focus", sid]]]);
    expect(focus[0][2]).toMatchObject({ timeout: 3000, shell: false });
    expect(rec.executeCalls.filter((c) => /^(workbench\.action\.|claude-vscode\.)/.test(c.id))).toEqual([]);
    expect(rec.infoMessages.some((m) => m.includes("has no open tab"))).toBe(false);
  });

  it("openSession records the terminal lookup when no terminal hosts the session", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    // A shell whose pid is neither the session's process nor one of its ancestors.
    rec.terminals.push({
      name: "zsh",
      shown: false,
      exitStatus: undefined,
      processId: Promise.resolve(990778),
      sent: [] as string[],
      show() {},
      sendText() {},
    });
    await rec.commands.get("claudeSessionMonitor.openSession")!({
      key: "claude:unhosted-session",
      provider: "claude",
      title: "Session in another terminal",
      sessionId: "unhosted-session",
      pid: 990779,
      bucket: "attention",
      sub: "your turn",
      capabilities: { focus: true, transcript: true, resume: true, kill: true, bulkInput: true },
      transcriptPath: `${HOME}/unhosted-session.jsonl`,
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: ["Session in another terminal"],
    });
    const file = `${HOME}/.claude/session-monitor/tabs-debug.json`;
    const record = await vi.waitFor(() => {
      const r = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(r).toMatchObject({ title: "Session in another terminal", action: "no-match -> prompt" });
      return r;
    });
    expect(record.terminalLookup.pid).toBe(990779);
    expect(record.terminalLookup.pidChain).toContain(990779);
    expect(record.terminalLookup.terminals).toContainEqual({ name: "zsh", pid: 990778 });
    expect(record.terminalLookup.via).toBeNull();
  });

  it("openSession has Claude Code show a session this window's Claude Code runs, whatever its tab label", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    // A session without an ai-title keeps its first prompt as tab label ("devam")
    // while its row shows the newest prompt ("evet"), and several tabs can share
    // that label: only Claude Code knows which tab hosts the session.
    const pid = process.ppid; // a live process, recorded as this window's tab process
    fs.mkdirSync(`${HOME}/.claude/sessions`, { recursive: true });
    fs.writeFileSync(
      `${HOME}/.claude/sessions/${pid}.json`,
      JSON.stringify({ pid, sessionId: "hosted-session", entrypoint: "claude-vscode" }),
    );
    rec.execFileImpl = (args) => {
      if (args[0] !== "ps" || !String(args[1]).includes("ppid=,pcpu=")) return false;
      args[args.length - 1](null, `${pid} ${process.pid} 0.0 1024\n`, "");
      return true;
    };
    await rec.commands.get("claudeSessionMonitor.openSession")!({
      key: "claude:hosted-session",
      provider: "claude",
      title: "evet",
      sessionId: "hosted-session",
      bucket: "attention",
      sub: "your turn",
      capabilities: { focus: true, transcript: true, resume: true, kill: true, bulkInput: true },
      transcriptPath: `${HOME}/hosted-session.jsonl`,
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: ["evet"],
    });
    await vi.waitFor(() =>
      expect(rec.executeCalls).toContainEqual({
        id: "claude-vscode.editor.open",
        args: ["hosted-session", undefined, undefined, undefined, undefined, { programmatic: true }],
      }),
    );
    expect(rec.infoMessages.filter((m) => m.includes("has no open tab"))).toEqual([]);
    const record = JSON.parse(fs.readFileSync(`${HOME}/.claude/session-monitor/tabs-debug.json`, "utf8"));
    expect(record.action).toBe("claude-vscode.editor.open (session runs in this window)");
  });

  describe("openSession on a session no tab or terminal of this window holds", () => {
    const row = (sessionId: string, title: string) => ({
      key: `claude:${sessionId}`,
      provider: "claude",
      title,
      sessionId,
      bucket: "attention",
      sub: "your turn",
      capabilities: { focus: true, transcript: true, resume: true, kill: true, bulkInput: true },
      transcriptPath: `${HOME}/.claude/projects/-work-repo/${sessionId}.jsonl`,
      tooltip: "",
      detail: "",
      lastActivityMs: Date.now(),
      stale: false,
      matchLabels: [title],
    });
    /** A live process outside this window that runs `sessionId`. */
    const runElsewhere = (sessionId: string, status: string) => {
      alive.add(4242);
      fs.mkdirSync(`${HOME}/.claude/sessions`, { recursive: true });
      fs.writeFileSync(`${HOME}/.claude/sessions/4242.json`, JSON.stringify({ pid: 4242, sessionId, entrypoint: "claude-vscode", status }));
    };
    const click = (sessionId: string, title: string) => rec.commands.get("claudeSessionMonitor.openSession")!(row(sessionId, title));
    const opened = (sid: string) => rec.executeCalls.filter((c) => c.id === "claude-vscode.editor.open" && c.args[0] === sid);
    const alive = new Set<number>();
    let answer: string | undefined;
    let kill: any;
    let info: any;

    beforeEach(() => {
      alive.clear();
      answer = undefined;
      kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
        if (!alive.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (signal === "SIGTERM") alive.delete(pid);
        return true;
      }) as any);
      info = vi.spyOn(vscodeWindow, "showInformationMessage").mockImplementation((async () => answer) as any);
      (vscodeWorkspace as any).workspaceFolders = [{ uri: { fsPath: "/work/repo" } }];
      rec.execFileImpl = (args) => {
        if (args[0] !== "ps") return false;
        const table = String(args[1]).includes("ppid=,pcpu=");
        args[args.length - 1](null, table ? "4242 77 0.0 1024\n" : "/x/anthropic.claude-code-2/resources/native-binary/claude\n", "");
        return true;
      };
      lastCtx = mkCtx();
      ext.activate(lastCtx);
      rec.executeCalls.length = 0;
    });
    afterEach(() => {
      (vscodeWorkspace as any).workspaceFolders = undefined;
      fs.rmSync(`${HOME}/.claude/sessions/4242.json`, { force: true });
      kill.mockRestore();
      info.mockRestore();
    });

    it("moves one that waits for an answer in another window: ends its process, then opens the tab", async () => {
      runElsewhere("waits-elsewhere", "waiting");
      answer = "Open Here";
      await click("waits-elsewhere", "Asks something");
      await vi.waitFor(() => expect(opened("waits-elsewhere")).toHaveLength(1));
      expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
      const [text, ...buttons] = info.mock.calls.at(-1);
      expect(text).toContain("is waiting for your answer in another window");
      expect(buttons).toEqual(["Open Here", "Open Transcript", "Copy ID"]);
    });

    it("stops nothing until Open Here is chosen", async () => {
      runElsewhere("idle-elsewhere", "idle");
      await click("idle-elsewhere", "Finished there");
      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      expect(kill).not.toHaveBeenCalledWith(4242, "SIGTERM");
      expect(opened("idle-elsewhere")).toEqual([]);
    });

    it("offers no move while the session works", async () => {
      runElsewhere("works-elsewhere", "busy");
      await click("works-elsewhere", "Works there");
      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      expect(info.mock.calls.at(-1).slice(1)).toEqual(["Open Transcript", "Copy ID"]);
    });

    it("opens one that runs nowhere in a tab without asking", async () => {
      await click("runs-nowhere", "Closed session");
      await vi.waitFor(() => expect(opened("runs-nowhere")).toHaveLength(1));
      expect(info).not.toHaveBeenCalled();
    });
  });

  it("persists a hidden ended Codex dismissal across activation reloads", async () => {
    const sessionId = "ended-codex-hidden";
    const codexDir = `${HOME}/.codex/session-monitor`;
    const statusFile = `${codexDir}/${sessionId}.json`;
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      statusFile,
      JSON.stringify({
        session_id: sessionId,
        provider: "codex",
        state: "ended",
        ts: Date.now() / 1000,
      }),
    );
    const sharedState = new Map<string, unknown>();

    const firstCtx = mkCtx(sharedState);
    lastCtx = firstCtx;
    ext.activate(firstCtx);
    await rec.commands.get("claudeSessionMonitor.clearEnded")!();

    const persisted = sharedState.get("dismissedSessionsV2") as Array<{
      key: string;
      at: number;
    }>;
    expect(persisted).toEqual([
      { key: `codex:${sessionId}`, at: expect.any(Number) },
    ]);
    expect(fs.existsSync(statusFile)).toBe(false);

    disposeCtx(firstCtx);
    lastCtx = mkCtx(sharedState);
    ext.activate(lastCtx);
    rec.commands.get("claudeSessionMonitor.refresh")!();

    expect(sharedState.get("dismissedSessionsV2")).toEqual(persisted);
  });

  it("removes a persisted tombstone after newer live activity", async () => {
    const sessionId = "active-after-dismissal";
    const now = Date.now();
    const sharedState = new Map<string, unknown>([
      [
        "dismissedSessionsV2",
        [{ key: `claude:${sessionId}`, at: now - 10_000 }],
      ],
    ]);
    const monitorDir = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(monitorDir, { recursive: true });
    fs.writeFileSync(
      `${monitorDir}/${sessionId}.json`,
      JSON.stringify({
        session_id: sessionId,
        provider: "claude",
        state: "working",
        ts: now / 1000,
        cwd: "/tmp/new-activity",
      }),
    );

    lastCtx = mkCtx(sharedState);
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate()

    expect(sharedState.get("dismissedSessionsV2")).toEqual([]);
  });

  it("backs off automatic Codex retries after a missing CLI but manual refresh forces one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // the 5 s poll interval must not pass by itself
    rec.config.set("enableClaude", false);
    rec.config.set("enableCodex", true);
    rec.config.set("codexPollSeconds", 5);
    rec.config.set("codexExecutable", "/missing/codex");
    lastCtx = mkCtx();

    ext.activate(lastCtx);
    await settleAsync();
    expect(rec.spawns).toHaveLength(1);
    expect(rec.spawns[0].slice(0, 2)).toEqual([
      "/missing/codex",
      ["app-server", "--stdio"],
    ]);

    rec.commands.get("claudeSessionMonitor.refresh")!();
    rec.commands.get("claudeSessionMonitor.refresh")!();
    await settleAsync();
    expect(rec.spawns).toHaveLength(1);

    await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
    expect(rec.spawns).toHaveLength(2);
  });

  it("a changed Codex setting polls at once: the same connection for the interval, a new one for the executable", async () => {
    const clients: unknown[] = [];
    const poll = vi.spyOn(CodexAppServerClient.prototype, "refresh").mockImplementation(async function (this: unknown) {
      clients.push(this);
      return { sessions: [], usage: null, health: { provider: "codex", state: "ready" } };
    });
    rec.config.set("enableCodex", true);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await settleAsync();
    fireConfigurationChange("claudeSessionMonitor.codexPollSeconds");
    await settleAsync();
    rec.config.set("codexExecutable", "/other/codex");
    fireConfigurationChange("claudeSessionMonitor.codexExecutable");
    await settleAsync();
    poll.mockRestore();
    expect(clients).toHaveLength(3);
    expect(clients[1]).toBe(clients[0]);
    expect(clients[2]).not.toBe(clients[1]);
  });

  it("cancels a scheduled auto-resume when Claude is disabled", async () => {
    // The first refresh can yield between transcript reads before we advance the clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const now = new Date("2030-01-01T00:00:00.000Z");
    vi.setSystemTime(now);
    const monitorDir = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(monitorDir, { recursive: true });
    fs.writeFileSync(
      `${monitorDir}/official-usage.json`,
      JSON.stringify({
        gauges: [
          {
            key: "session",
            label: "Session",
            pct: 99,
            resetMs: now.getTime() + 10_000,
          },
        ],
        ts: now.getTime() / 1000,
      }),
    );
    stopAtLimit("limited");
    rec.config.set("enableClaude", true);
    rec.config.set("autoResumeAfterReset", true);
    lastCtx = mkCtx();

    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate()
    expect(fs.readFileSync(`${monitorDir}/csm-debug.log`, "utf8")).toContain(
      "auto-resume scheduled",
    );

    rec.config.set("enableClaude", false);
    fireConfigurationChange("claudeSessionMonitor.enableClaude");
    await vi.advanceTimersByTimeAsync(120_000);

    expect(
      rec.executeCalls.filter(
        ({ id }) => id === "claudeSessionMonitor.resumeAll",
      ),
    ).toHaveLength(0);
  });

  it("resumes each provider with shellPath and an unescaped shellArgs array", () => {
    rec.config.set("codexExecutable", "/opt/Codex Bin/codex");
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const resume = rec.commands.get("claudeSessionMonitor.resumeSession")!;

    resume({
      key: "codex:unused",
      provider: "codex",
      sessionId: `codex id with 'quotes'`,
      title: "Codex session",
      cwd: "/tmp/codex workspace",
    });
    resume({
      key: "claude:unused",
      provider: "claude",
      sessionId: `claude id with "quotes"`,
      title: "Claude session",
      cwd: "/tmp/claude workspace",
    });

    expect(rec.terminals).toHaveLength(2);
    expect(rec.terminals[0]).toMatchObject({
      shown: true,
      options: {
        cwd: "/tmp/codex workspace",
        shellPath: "/opt/Codex Bin/codex",
        shellArgs: ["resume", `codex id with 'quotes'`],
      },
    });
    expect(rec.terminals[1]).toMatchObject({
      shown: true,
      options: {
        cwd: "/tmp/claude workspace",
        shellPath: "claude",
        shellArgs: ["--resume", `claude id with "quotes"`],
      },
    });
  });

  it("resumes Claude by the absolute path `which claude` resolved at activation", async () => {
    fs.mkdirSync(`${HOME}/bin`, { recursive: true });
    fs.writeFileSync(`${HOME}/bin/claude`, "#!/bin/sh\n", { mode: 0o755 });
    rec.execFileImpl = (args) => {
      if (args[0] !== "which") return false;
      args[args.length - 1](null, `${HOME}/bin/claude\n`, "");
      return true;
    };
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await settleAsync();
    rec.commands.get("claudeSessionMonitor.resumeSession")!({
      key: "claude:abs",
      provider: "claude",
      sessionId: "abs-session",
      title: "Claude session",
      cwd: "/tmp/claude workspace",
    });
    expect(rec.terminals.at(-1)).toMatchObject({
      options: { shellPath: `${HOME}/bin/claude`, shellArgs: ["--resume", "abs-session"] },
    });
  });

  it("deactivate() does not throw", () => {
    expect(() => ext.deactivate()).not.toThrow();
  });
});

describe("a failing refresh stage or feature start does not stop the others", () => {
  const MON = `${HOME}/.claude/session-monitor`;
  const SID = "s-stage";
  // csm-debug.log lines that mention `text`.
  const logged = (text: string): number =>
    fs.existsSync(`${MON}/csm-debug.log`)
      ? fs.readFileSync(`${MON}/csm-debug.log`, "utf8").split("\n").filter((l) => l.includes(text)).length
      : 0;
  const rowIds = (payload: any): string[] => payload.groups.flatMap((g: any) => g.rows.map((r: any) => r.id));
  const refresh = () => rec.commands.get("claudeSessionMonitor.refresh")!();
  let samples = 0; // `ps -axo` runs: the resource sampler, the last stage of a refresh
  let hook: Record<string, unknown> = {}; // the session's hook record

  beforeEach(() => {
    rec.execFileImpl = (args) => {
      if (args[0] !== "ps" || args[1]?.[0] !== "-axo") return false;
      samples++;
      args[args.length - 1](null, "", "");
      return true;
    };
    samples = 0;
    // A your-turn session with a live pid: every refresh has its row and a process to sample.
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const dir = `${HOME}/.claude/projects/-repo`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(MON, { recursive: true });
    const tx = `${dir}/${SID}.jsonl`;
    const lines = [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "run the tests" }] }, timestamp: iso(now - 40) },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }, timestamp: iso(now - 30) },
    ];
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    hook = { session_id: SID, provider: "claude", state: "idle", ts: now - 35, cwd: "/repo", transcript_path: tx, pid: process.pid };
    fs.writeFileSync(`${MON}/${SID}.json`, JSON.stringify(hook));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Activates with a workspace state (so the limits payload is built) and resolves both views;
  // setting broken.sessions / broken.limits makes that view's postMessage throw. A view is sent
  // a payload only when it changed: change() gives the next refresh a new one for each view.
  async function activateWithViews() {
    const ctx = mkCtx();
    const workspace = new Map<string, unknown>();
    ctx.workspaceState = { get: (k: string, def?: unknown) => (workspace.has(k) ? workspace.get(k) : def), update: () => Promise.resolve() };
    lastCtx = ctx;
    ext.activate(ctx);
    const sessions: any[] = [];
    const limits: any[] = [];
    const works: any[] = []; // the Works tab's side channel, kept apart like the Burn tab's
    const broken = { sessions: false, limits: false };
    const resolve = (id: string, post: (m: any) => void) => {
      const view = webviewView({ options: {}, html: "", onDidReceiveMessage: () => ({ dispose() {} }), postMessage: post });
      rec.webviews.find((w) => w.id === id)!.p.resolveWebviewView(view);
      return view;
    };
    const webviews = {
      sessions: resolve("claudeSessionMonitor.view", (m) => {
        if (broken.sessions) throw new Error("sessions view gone");
        sessions.push(m);
      }),
      limits: resolve("claudeSessionMonitor.limits", (m) => {
        if (m?.type === "burn") return;
        if (m?.type === "works") return void works.push(m);
        if (broken.limits) throw new Error("limits view gone");
        limits.push(m);
      }),
    };
    let changes = 0;
    const change = (): void => {
      changes++;
      workspace.set("csm.expandedAccounts", { [`card-${changes}`]: true }); // the limits payload carries it back (ui)
      fs.writeFileSync(`${MON}/${SID}.json`, JSON.stringify({ ...hook, prompt: `prompt ${changes}` })); // the session row's title
    };
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate(), reaches both views
    return { sessions, limits, works, broken, webviews, change };
  }

  it("a throwing continuity stage still lets the sessions payload, the tab waker and the sampler run, and is logged once", async () => {
    vi.spyOn(ContinuityServer.prototype, "observe").mockImplementation(() => {
      throw new Error("continuity broke");
    });
    const wake = vi.spyOn(TabWaker.prototype, "observe");
    const { sessions } = await activateWithViews();
    expect(rowIds(sessions[sessions.length - 1])).toContain(`claude:${SID}`);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(samples).toBe(1);
    await refresh();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(logged("continuity broke")).toBe(1);
  });

  it("a throwing limits payload is logged once while the sessions payload and the later stages still run", async () => {
    const cont = vi.spyOn(ContinuityServer.prototype, "observe");
    const wake = vi.spyOn(TabWaker.prototype, "observe");
    const { sessions, limits, broken, change } = await activateWithViews();
    expect(limits.length).toBeGreaterThan(0);
    broken.limits = true;
    const before = [sessions.length, cont.mock.calls.length, wake.mock.calls.length];
    change();
    await refresh();
    change();
    await refresh();
    expect([sessions.length, cont.mock.calls.length, wake.mock.calls.length]).toEqual(before.map((n) => n + 2));
    expect(logged("limits view gone")).toBe(1);
    expect(cont.mock.invocationCallOrder.at(-1)).toBeLessThan(wake.mock.invocationCallOrder.at(-1)!); // continuity goes first in a refresh
  });

  it("a throwing sessions push is logged once while the limits payload and the later stages still run", async () => {
    const cont = vi.spyOn(ContinuityServer.prototype, "observe");
    const wake = vi.spyOn(TabWaker.prototype, "observe");
    const { sessions, limits, broken, change } = await activateWithViews();
    broken.sessions = true;
    const before = [limits.length, cont.mock.calls.length, wake.mock.calls.length];
    change();
    await expect(refresh()).resolves.toBeUndefined();
    change();
    await refresh();
    expect([limits.length, cont.mock.calls.length, wake.mock.calls.length]).toEqual(before.map((n) => n + 2));
    expect(logged("sessions view gone")).toBe(1);
    broken.sessions = false; // the view is back: the next refresh delivers the payload it could not post
    const shown = sessions.length;
    await refresh();
    expect(sessions.length).toBe(shown + 1);
    expect(rowIds(sessions[sessions.length - 1])).toContain(`claude:${SID}`);
  });

  it("a view is sent a payload only when it changed and nothing while hidden; shown again, it gets the latest at once", async () => {
    vi.useFakeTimers(); // a still clock: the row ages do not move between refreshes
    const { sessions, limits, works, webviews, change } = await activateWithViews();
    const posts = () => [sessions.length, limits.length];
    expect(posts()).toEqual([1, 1]); // resolving a view posts what the first refresh built
    expect(works).toHaveLength(1); // the Works tab's plans go out beside the update, built by the first refresh
    expect(works[0]).toMatchObject({ type: "works", rows: [] }); // no session of this test names a plan
    await refresh();
    await refresh();
    expect(posts()).toEqual([1, 1]);
    change();
    await refresh();
    expect(posts()).toEqual([2, 2]);
    setVisible(webviews.sessions, false);
    change();
    await refresh();
    expect(posts()).toEqual([2, 3]); // the hidden view was sent nothing
    setVisible(webviews.sessions, true);
    expect(posts()).toEqual([3, 3]); // shown again: the latest payload, without waiting for a refresh
    expect(sessions[2].groups.flatMap((g: any) => g.rows.map((r: any) => r.title))).toContain("prompt 2");
  });

  it("showTokenStats redraws the limits view at once, without a refresh", async () => {
    vi.useFakeTimers();
    const { limits } = await activateWithViews();
    expect(limits.at(-1).showTokenStats).toBe(false);
    rec.config.set("showTokenStats", true);
    fireConfigurationChange("claudeSessionMonitor.showTokenStats");
    expect(limits.at(-1).showTokenStats).toBe(true);
  });

  it("a feature that throws at activation leaves the others registered and the first refresh running", async () => {
    vi.spyOn(TabWaker.prototype, "start").mockImplementation(() => {
      throw new Error("waker start broke");
    });
    const cont = vi.spyOn(ContinuityServer.prototype, "observe");
    const pending = activateWithViews();
    await expect(pending).resolves.toBeDefined();
    const views = await pending;
    expect(rec.commands.has("claudeSessionMonitor.remoteStatus")).toBe(true); // the remote bridge, started before
    expect(cont).toHaveBeenCalledTimes(1); // the continuity server, started after, observed by the first refresh
    expect(rec.commands.has("claudeSessionMonitor.openRestartGuard")).toBe(true); // the restart guard, started last
    expect(rowIds(views.sessions[views.sessions.length - 1])).toContain(`claude:${SID}`);
    expect(logged("waker start broke")).toBe(1);
  });
});

describe("refreshes wake only for files that matter and start at least 1 s apart", () => {
  const UUID = "e7ec778d-bd90-48a0-8fad-0dbd854ddb1e";
  const watcher = (dir: string) => watchRec.watchers.find((w) => w.dir === dir)!;

  beforeEach(() => {
    watchRec.watchers.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("only a hook record or a top-level transcript wakes a refresh; the log, state and temp files never do", async () => {
    vi.useFakeTimers();
    rec.config.set("pollIntervalMs", 600_000); // the timer stays out of the way
    const cont = vi.spyOn(ContinuityServer.prototype, "observe"); // one call per refresh
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(5_000);
    const monitor = watcher(`${HOME}/.claude/session-monitor`);
    const projects = watcher(`${HOME}/.claude/projects`);
    const base = cont.mock.calls.length;
    for (const name of ["csm-debug.log", "token-offsets.json", "token-buckets.json", "accounts.json", "official-usage.json", `.${UUID}.abc123.tmp`]) {
      monitor.fire("change", name);
    }
    projects.fire("change", `-repo/${UUID}/subagents/agent-a1.jsonl`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cont.mock.calls.length).toBe(base);
    monitor.fire("rename", `${UUID}.json`);
    await vi.advanceTimersByTimeAsync(300);
    expect(cont.mock.calls.length).toBe(base + 1);
    await vi.advanceTimersByTimeAsync(2_000);
    projects.fire("change", `-repo/${UUID}.jsonl`);
    await vi.advanceTimersByTimeAsync(300);
    expect(cont.mock.calls.length).toBe(base + 2);
  });

  it("timer and watcher refreshes start at least 1 s apart", async () => {
    vi.useFakeTimers();
    rec.config.set("pollIntervalMs", 500); // the timer asks twice a second
    const starts: number[] = [];
    vi.spyOn(ContinuityServer.prototype, "observe").mockImplementation(() => {
      starts.push(Date.now());
    });
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const monitor = watcher(`${HOME}/.claude/session-monitor`);
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(250);
      monitor.fire("rename", `${UUID}.json`); // and a hook record changes every 250 ms
    }
    await vi.advanceTimersByTimeAsync(1_000);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    expect(starts.length).toBeGreaterThan(4);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000);
  });

  it("refresh requests made while one runs share it", async () => {
    const cont = vi.spyOn(ContinuityServer.prototype, "observe"); // one call per refresh
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const refresh = rec.commands.get("claudeSessionMonitor.refresh")!;
    await refresh(); // the first refresh, started by activate()
    const base = cont.mock.calls.length;
    await Promise.all([refresh(), refresh(), refresh()]);
    expect(cont.mock.calls.length).toBe(base + 1);
  });

  it("a Codex poll refreshes only when its data changed", async () => {
    vi.useFakeTimers();
    rec.config.set("enableClaude", false);
    rec.config.set("enableCodex", true);
    rec.config.set("codexExecutable", "/missing/codex");
    rec.config.set("pollIntervalMs", 600_000);
    const cont = vi.spyOn(ContinuityServer.prototype, "observe"); // one call per refresh
    lastCtx = mkCtx();
    ext.activate(lastCtx); // refresh 1; its poll finds no CLI: loading -> degraded, a change
    await vi.advanceTimersByTimeAsync(1_500);
    expect(rec.spawns).toHaveLength(1);
    expect(cont).toHaveBeenCalledTimes(2);
    await rec.commands.get("claudeSessionMonitor.refreshUsage")!(); // a forced poll sees the same degraded state
    await vi.advanceTimersByTimeAsync(1_500);
    expect(rec.spawns).toHaveLength(2);
    expect(cont).toHaveBeenCalledTimes(2);
  });
});

it("a command another extension already took stops the activation before anything runs by itself", async () => {
  const { commands } = await import("vscode");
  const register = commands.registerCommand;
  const taken = vi.spyOn(commands, "registerCommand").mockImplementation((id, run) => {
    if (id === "claudeSessionMonitor.killProcess") throw new Error("command already exists");
    return register(id, run);
  });
  rec.config.set("wakeDeadTabs", true);
  const wake = vi.spyOn(TabWaker.prototype, "start");
  lastCtx = mkCtx();
  try {
    expect(() => ext.activate(lastCtx)).toThrow("already exists");
    expect(rec.bridgeDeps).toBeNull();
    expect(wake).not.toHaveBeenCalled();
  } finally {
    taken.mockRestore();
    wake.mockRestore();
  }
});

it("a resourceSampleMs that is not a number samples nothing", async () => {
  rec.config.set("resourceSampleMs", "8s");
  lastCtx = mkCtx();
  ext.activate(lastCtx);
  await rec.commands.get("claudeSessionMonitor.refresh")!();
  await rec.commands.get("claudeSessionMonitor.refresh")!();
  expect(rec.execFiles.filter(([file, args]) => file === "ps" && args.includes("pid=,ppid=,pcpu=,rss="))).toEqual([]);
});

describe("the token scan", () => {
  it("runs no earlier than 60 s after activation, when Claude Code has restored its tabs", async () => {
    vi.useFakeTimers();
    const buckets = `${HOME}/.claude/session-monitor/token-buckets.json`; // written by every scan
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    expect(fs.existsSync(buckets)).toBe(false);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fs.existsSync(buckets)).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fs.existsSync(buckets)).toBe(true);
  });
});

describe("active login and Use this account", () => {
  const UA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const UB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const MON = `${HOME}/.claude/session-monitor`;
  const SW = `${HOME}/.claude/state/claude-switch`;
  const session = (pct: number) => [{ key: "session", label: "Session (5h)", pct, resetMs: null }];
  const snapFile = (id: string) => `${MON}/official-usage-${id.slice(0, 16)}.json`;
  const registry = () => JSON.parse(fs.readFileSync(`${MON}/accounts.json`, "utf8"));
  const debugLog = () => fs.readFileSync(`${MON}/csm-debug.log`, "utf8");

  function writeLogin(id: string, email: string): void {
    fs.writeFileSync(`${HOME}/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: email } }));
  }
  function writePanel(id: string, email: string, tsSec = Date.now() / 1000, extra: object[] = []): void {
    fs.mkdirSync(SW, { recursive: true });
    const accounts = [{ uuid: UA, email: "a@x.com", rank: 1 }, { uuid: UB, email: "b@x.com", rank: 2 }, ...extra];
    fs.writeFileSync(`${SW}/panel.json`, JSON.stringify({ v: 1, ts: tsSec, active: { uuid: id, email }, priority: ["a@x.com", "b@x.com"], accounts, events: [] }));
  }
  // Every claude-switch surface is gated on this executable existing.
  function installSwitchCli(): void {
    fs.mkdirSync(`${HOME}/.claude/bin`, { recursive: true });
    fs.writeFileSync(`${HOME}/.claude/bin/claude-switch`, "#!/bin/sh\n", { mode: 0o755 });
  }
  // A fake claude-switch child per run: it ends only when the test calls exit(),
  // which writes its output into the files the runner handed to it.
  function fakeSwitch(): { calls: string[][]; children: any[]; exit(i: number, code: number, stdout?: string, stderr?: string): void } {
    const calls: string[][] = [];
    const children: any[] = [];
    rec.spawnImpl = (args) => {
      if (!String(args[0]).endsWith("/.claude/bin/claude-switch")) return undefined;
      calls.push(args[1]);
      const child: any = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn(), stdio: args[2].stdio });
      children.push(child);
      return child;
    };
    const exit = (i: number, code: number, stdout = "", stderr = ""): void => {
      fs.writeSync(children[i].stdio[1], stdout);
      fs.writeSync(children[i].stdio[2], stderr);
      children[i].emit("close", code, null);
    };
    return { calls, children, exit };
  }
  // Registry still on A (the state the 2.20 panel was stuck in); the shared live
  // snapshot holds A's gauges without an acct tag, as an older build wrote it.
  function seedRegistryOnA(): void {
    fs.mkdirSync(MON, { recursive: true });
    const accounts = [{ id: UA, email: "a@x.com", lastSeenTs: 100 }, { id: UB, email: "b@x.com", lastSeenTs: 50 }];
    fs.writeFileSync(`${MON}/accounts.json`, JSON.stringify({ v: 1, activeId: UA, accounts }));
    fs.writeFileSync(snapFile(UA), JSON.stringify({ gauges: session(100), ts: Date.now() / 1000 - 30 }));
    fs.writeFileSync(snapFile(UB), JSON.stringify({ gauges: session(12), ts: Date.now() / 1000 - 120 }));
    fs.writeFileSync(`${MON}/official-usage.json`, JSON.stringify({ gauges: session(100), ts: Date.now() / 1000 - 30 }));
  }
  function activateWithLimitsView(secrets?: Record<string, string>): { posted: any[]; burnPosted: any[]; send: (m: any) => void } {
    const ctx = mkCtx();
    ctx.workspaceState = { get: (_k: string, def?: unknown) => def, update: () => Promise.resolve() };
    if (secrets) ctx.secrets.get = (k: string) => Promise.resolve(secrets[k]);
    lastCtx = ctx;
    ext.activate(ctx);
    const posted: any[] = [];
    const burnPosted: any[] = []; // Burn tab rankings, kept apart so posted[posted.length - 1] stays the limits payload
    let onMessage: (m: any) => void = () => undefined;
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.limits")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: (fn: (m: any) => void) => { onMessage = fn; }, postMessage: (m: any) => { if (m?.type !== "works") (m?.type === "burn" ? burnPosted : posted).push(m); } }),
    );
    return { posted, burnPosted, send: (m) => onMessage(m) };
  }
  const card = (payload: any, id: string) => payload.providers.find((p: any) => p.accountId === id);

  it("marks the ~/.claude.json login active at once while usage fetches fail, with its own gauge in the card and status bar", async () => {
    seedRegistryOnA();
    writeLogin(UB, "b@x.com");
    const { posted } = activateWithLimitsView();
    await vi.waitFor(() => expect(registry().activeId).toBe(UB));
    await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).active).toBe(true));
    const last = posted[posted.length - 1];
    expect(card(last, UA).active).toBe(false);
    expect(card(last, UB).gauges[0].pct).toBe(12); // B's own last fetch, not A's 100%
    expect(rec.statusBars[0].text).toContain("$(account) b 12%");
    expect(rec.statusBars[0].text).not.toContain("100%");
    expect(rec.statusBars[0].tooltip).toContain("Claude account: b@x.com (active)");
    expect(debugLog()).toContain("active: b@x.com (acct bbbbbbbb, from claude.json)");
  });

  it("a claude-switch panel.json fresher than ~/.claude.json decides the active login", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${HOME}/.claude.json`, old, old);
    writePanel(UB, "b@x.com");
    activateWithLimitsView();
    await vi.waitFor(() => expect(registry().activeId).toBe(UB));
    expect(debugLog()).toContain("from panel.json");
  });

  it("Limit resets: with claude-switch the payload carries the Resets tab in card order and remembers the chosen tab; without the Claude Code CLI it says so and nothing is called", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    const { posted, send } = activateWithLimitsView();
    const saved = new Map<string, unknown>(); // this test checks the chosen tab is kept, so its workspaceState keeps what is stored
    lastCtx.workspaceState = { get: (k: string, def?: unknown) => (saved.has(k) ? saved.get(k) : def), update: (k: string, v: unknown) => { saved.set(k, v); return Promise.resolve(); } };
    await vi.waitFor(() => expect(posted[posted.length - 1]?.resets?.cliMissing).toBe(true));
    const last = posted[posted.length - 1];
    expect(last.ui.tab).toBe("accounts");
    expect(last.resets.total).toBeNull();
    expect(last.resets.accounts.map((a: { id: string; email: string; name: string }) => [a.id, a.email, a.name])).toEqual([[UB, "b@x.com", "b"], [UA, "a@x.com", "a"]]); // a is full
    send({ type: "setUi", key: "tab", value: "bogus" });
    send({ type: "setUi", key: "tab", value: "resets" });
    expect([...saved]).toEqual([["csm.limitsTab", "resets"]]); // the unknown tab was not stored
    send({ type: "useReset", key: `${UA}|full`, at: 5 });
    await vi.waitFor(() => expect(posted[posted.length - 1].resets.done).toEqual({ at: 5 }));
    expect(posted[posted.length - 1].ui.tab).toBe("resets");
    expect(fetchMock.mock.calls.filter((c: unknown[]) => /cedar_ember|reset_rate_limits/.test(String(c[0])))).toEqual([]);
    expect(debugLog()).toContain("resets: Claude Code CLI not found, usage polls carry no reset data");
  });

  it("Burn tab: the ranking goes to the Usage limits view (no Limit burn view); a listed window changes it, anything else does nothing", async () => {
    const { posted, burnPosted, send } = activateWithLimitsView();
    expect(rec.webviews.map((w: { id: string }) => w.id)).not.toContain("claudeSessionMonitor.burn");
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    expect(posted[posted.length - 1].burnOn).toBe(true);
    for (const m of [{ type: "burnWindow" }, { type: "burnWindow", ms: "3600000" }, { type: "burnWindow", ms: Number.NaN }, { type: "burnWindow", ms: -1 },
      { type: "burnWindow", ms: 12_345 }, { type: "openSession" }, { type: "openSession", id: "" }, { type: "openSession", id: 7 }]) send(m);
    send({ type: "burnWindow", ms: 3_600_000 });
    await vi.waitFor(() => expect(burnPosted[burnPosted.length - 1]).toMatchObject({ type: "burn", windowMs: 3_600_000 }));
    expect(burnPosted.every((p) => p.windowMs === 15 * 60_000 || p.windowMs === 3_600_000)).toBe(true);
  });

  // Limit resets ride on the usage polls: a passive account with a fresh token (claude-switch installed).
  const FABLE_GRANT = { id: "launch-2610-fable", resets_left: 1, ends_at: "2027-03-09T07:59:00Z", clears: ["five_hour", "seven_day_overage_included"], paused: false, usable_now: true, use_requires_limit: false, type: "full", gives_back_weekly: true, unavailable_reason: null };
  const passiveB = () => ({ [`csm.oauth.${UB}`]: JSON.stringify({ accessToken: "at-b", refreshToken: "rt-b", expiresAt: Date.now() + 3_600_000 }), [`csm.token.${UB}`]: "at-b" });
  const PROFILE = "https://api.anthropic.com/api/oauth/profile";
  function usageReplies(body: unknown): ReturnType<typeof vi.fn> {
    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    // B's login is seeded into claude-switch's vault only once the profile names B for it.
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => (url === PROFILE ? { account: { uuid: UB } } : body) }));
    return fetchMock;
  }

  it("Limit resets ride on the usage poll: cedar_ember under the CLI User-Agent, saved to resets-<uuid>.json, shown at once after a reload", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    fs.mkdirSync(`${HOME}/.local/share/claude/versions`, { recursive: true });
    fs.writeFileSync(`${HOME}/.local/share/claude/versions/2.1.322`, "");
    const fetchMock = usageReplies({ five_hour: { utilization: 37, resets_at: null }, cedar_ember: { eligible: true, at_limit: false, grants: [FABLE_GRANT], next_grant_id: "launch-2610-fable" } });
    try {
      const { posted } = activateWithLimitsView(passiveB());
      const file = `${MON}/resets-${UB}.json`;
      await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
      const calls = fetchMock.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("https://api.anthropic.com/api/oauth/usage"));
      expect(calls).toHaveLength(1); // the poll itself, no separate listing call
      expect(calls[0][0]).toBe("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1");
      expect(calls[0][1].headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer at-b", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.322 (external, cli)" });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).status.grants.map((g: { id: string }) => g.id)).toEqual(["launch-2610-fable"]);
      await vi.waitFor(() => expect(posted[posted.length - 1].resets.total).toBe(1));
      const b = posted[posted.length - 1].resets.accounts.find((x: { id: string }) => x.id === UB);
      expect(b.kinds.map((k: { kind: string; count: number; usable: boolean }) => [k.kind, k.count, k.usable])).toEqual([["fable", 1, true]]);
      expect(card(posted[posted.length - 1], UB).gauges[0].pct).toBe(37); // gauges parsed as before (the seed had 12)
      expect(debugLog()).toContain("resets: b@x.com fable=1");

      // Reload: the saved reading is on the Resets tab before any poll, and opening the tab calls nothing.
      disposeCtx(lastCtx);
      fetchMock.mockClear();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
      const again = activateWithLimitsView(passiveB());
      await vi.waitFor(() => expect(again.posted.length).toBeGreaterThan(0));
      const r = again.posted[again.posted.length - 1].resets;
      expect(r.total).toBe(1);
      expect(r.accounts.find((x: { id: string }) => x.id === UB).kinds[0]).toMatchObject({ kind: "fable", count: 1, usable: true });
      again.send({ type: "setUi", key: "tab", value: "resets" });
      expect(fetchMock.mock.calls).toEqual([]);
    } finally {
      ((globalThis as any).fetch as ReturnType<typeof vi.fn>).mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("without the Claude Code CLI the usage poll is the plain request it always was and nothing is saved", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const fetchMock = usageReplies({ five_hour: { utilization: 37, resets_at: null } });
    try {
      const { posted } = activateWithLimitsView(passiveB());
      await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).gauges[0]?.pct).toBe(37));
      const calls = fetchMock.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("https://api.anthropic.com/api/oauth/usage"));
      expect(calls.map((c: unknown[]) => c[0])).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
      expect(calls[0][1].headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer at-b", "anthropic-beta": "oauth-2025-04-20" });
      expect(fs.existsSync(`${MON}/resets-${UB}.json`)).toBe(false);
      expect(posted[posted.length - 1].resets.cliMissing).toBe(true);
    } finally {
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("Use this account: Switching… while claude-switch runs, then re-resolves and re-renders on exit", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const sw = fakeSwitch();
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const at = Date.now();
    send({ type: "useAccount", email: "b@x.com", at });
    expect(sw.calls).toEqual([["use", "b@x.com"]]);
    expect(posted[posted.length - 1].usePending).toBe("b@x.com");
    setTimeout(() => {
      writeLogin(UB, "b@x.com");
      writePanel(UB, "b@x.com");
      sw.exit(0, 0, "active: b@x.com (Max)\n");
    }, 30);
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult).toEqual({ email: "b@x.com", at, ok: true, text: "active: b@x.com (Max)" }));
    const last = posted[posted.length - 1];
    expect(last.usePending).toBeUndefined();
    expect(card(last, UB).active).toBe(true);
    expect(card(last, UB).hdr.chip).toBe("active");
    expect(card(last, UA).active).toBe(false);
    expect(registry().activeId).toBe(UB);
    expect(debugLog()).toMatch(/use: b@x\.com \d+ms \(cli \d+ms, ok: active: b@x\.com \(Max\)\)/);
  });

  it("Use this account shows the CLI's error text in the panel and keeps the active login", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const sw = fakeSwitch();
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    send({ type: "useAccount", email: "b@x.com", at: Date.now() });
    sw.exit(0, 2, "", "claude-switch: vault for b@x.com has no oauthAccount; log in once with that account\n");
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult?.ok).toBe(false));
    const last = posted[posted.length - 1];
    expect(last.useResult.text).toBe("claude-switch: vault for b@x.com has no oauthAccount; log in once with that account");
    expect(card(last, UA).active).toBe(true);
    expect(registry().activeId).toBe(UA);

    send({ type: "useAccount", email: "nobody@x.com", at: Date.now() }); // not in panel.json: answered without running the CLI
    expect(posted[posted.length - 1].useResult).toMatchObject({ email: "nobody@x.com", ok: false });
    expect(posted[posted.length - 1].useResult.text).toContain("does not list this account");
  });

  it("a remote switch with claude-switch installed answers 'started' at once, runs claude-switch use, and the account list shows the result later", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const sw = fakeSwitch();
    const { posted } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    expect(await rec.bridgeDeps.execute({ id: "c1", type: "switchAccount", account: "b@x.com" })).toEqual({
      ok: true,
      message: "started: claude-switch use b@x.com; the account list shows the result when it finishes",
    });
    expect(sw.calls).toEqual([["use", "b@x.com"]]); // still running: the phone already has its answer
    expect(posted[posted.length - 1].usePending).toBe("b@x.com");
    writeLogin(UB, "b@x.com");
    writePanel(UB, "b@x.com");
    sw.exit(0, 0, "active: b@x.com (Max)\n");
    await vi.waitFor(() => expect(registry().activeId).toBe(UB));
    expect(rec.bridgeDeps.accounts().accounts.find((a: any) => a.id === UB)?.active).toBe(true);
  });

  it("a remote switch refuses, without running claude-switch, while panel.json is older than 5 minutes", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com", Date.now() / 1000 - 400);
    const sw = fakeSwitch();
    const { posted } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const out = await rec.bridgeDeps.execute({ id: "c2", type: "switchAccount", account: "b@x.com" });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/^claude-switch's panel\.json is 40\d s old \(over 5 min\); not switching$/);
    expect(sw.calls).toEqual([]);
  });

  // Fake timers and Date only: setImmediate stays real, so settleAsync() lets file reads finish.
  const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });

  it("every status bar redraw, the resource sampler's too, names the active login with its own usage", async () => {
    fakeClock();
    seedRegistryOnA(); // the live snapshot still holds A's 100%
    writeLogin(UB, "b@x.com");
    activateWithLimitsView();
    await vi.waitFor(() => expect(rec.statusBars[0].text).toContain("$(account) b 12%"));
    const bar = rec.statusBars[0];
    const texts: string[] = [];
    let text: string = bar.text;
    Object.defineProperty(bar, "text", { get: () => text, set: (v: string) => { text = v; texts.push(v); } });
    await vi.advanceTimersByTimeAsync(10_000); // ~6 ticks and 2-3 resource samples (no session pids: the sampler redraws at once)
    expect(texts.length).toBeGreaterThan(6);
    for (const t of texts) expect(t).toContain("$(account) b 12%");
  });

  it("the active card shows a background fetch newer than its live poll, and the live poll never overwrites it", async () => {
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    // A's live poll is from before a switch away (100%); a background poll since then saw it at 4% after its reset.
    fs.writeFileSync(`${MON}/official-usage.json`, JSON.stringify({ gauges: session(100), ts: Date.now() / 1000 - 600, acct: UA }));
    fs.writeFileSync(snapFile(UA), JSON.stringify({ gauges: session(4), ts: Date.now() / 1000 - 30 }));
    const { posted } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    rec.commands.get("claudeSessionMonitor.refresh")!();
    rec.commands.get("claudeSessionMonitor.refresh")!();
    const last = posted[posted.length - 1];
    expect(card(last, UA).active).toBe(true);
    expect(card(last, UA).gauges[0].pct).toBe(4);
    expect(rec.statusBars[0].text).toContain("$(account) a 4%");
  });

  it("Use this account recovers from a synchronous spawn failure: the error shows and the next click runs", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    let calls = 0;
    rec.spawnImpl = (args) => {
      if (!String(args[0]).endsWith("/.claude/bin/claude-switch")) return undefined;
      calls++;
      throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG", syscall: "spawn" });
    };
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const at = Date.now();
    expect(() => send({ type: "useAccount", email: "b@x.com", at })).not.toThrow();
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult).toEqual({ email: "b@x.com", at, ok: false, text: "could not start claude-switch: spawn E2BIG" }));
    expect(posted[posted.length - 1].usePending).toBeUndefined();
    send({ type: "useAccount", email: "b@x.com", at: Date.now() });
    expect(calls).toBe(2); // not refused as "already switching"
    expect(debugLog()).toContain("use: b@x.com");
  });

  it("after 90 s the panel stops showing Switching… but claude-switch use runs on: never signaled, nothing new starts, and its late exit still switches the login", async () => {
    fakeClock();
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const sw = fakeSwitch();
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const at = Date.now();
    send({ type: "useAccount", email: "b@x.com", at });
    expect(posted[posted.length - 1].usePending).toBe("b@x.com");
    await vi.advanceTimersByTimeAsync(88_000);
    expect(posted[posted.length - 1].usePending).toBe("b@x.com");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(posted[posted.length - 1].usePending).toBeUndefined();
    expect(posted[posted.length - 1].useResult).toEqual({
      email: "b@x.com",
      at,
      ok: false,
      running: true,
      text: "claude-switch use has been running for 90 s; the panel will update from panel.json when it finishes",
    });
    expect(debugLog()).toContain("still running: claude-switch use has been running for 90 s");

    const again = Date.now();
    send({ type: "useAccount", email: "b@x.com", at: again }); // the buttons are back, but the run goes on: nothing new starts
    expect(sw.calls).toEqual([["use", "b@x.com"]]);
    expect(posted[posted.length - 1].useResult).toEqual({ email: "b@x.com", at: again, ok: false, text: "claude-switch use b@x.com is still running (started 92 s ago)" });

    await vi.advanceTimersByTimeAsync(150_000); // minutes past any old timeout
    expect(sw.children[0].kill).not.toHaveBeenCalled();
    writeLogin(UB, "b@x.com");
    writePanel(UB, "b@x.com");
    sw.exit(0, 0, "active: b@x.com (Max)\n"); // the run finishes late
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult).toEqual({ email: "b@x.com", at, ok: true, text: "active: b@x.com (Max)" }));
    expect(card(posted[posted.length - 1], UB).active).toBe(true);
    expect(registry().activeId).toBe(UB);
    expect(debugLog()).toMatch(/use: b@x\.com \d+ms \(cli \d+ms, ok: active: b@x\.com \(Max\)\)/);
    expect(sw.children[0].kill).not.toHaveBeenCalled();
  });

  it("one claude-switch run at a time: Refresh Usage while use runs starts no tick, and Use while the tick runs starts nothing", async () => {
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const sw = fakeSwitch();
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    send({ type: "useAccount", email: "b@x.com", at: Date.now() });
    await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
    expect(sw.calls).toEqual([["use", "b@x.com"]]);
    expect(rec.statusMessages).toContainEqual(expect.stringMatching(/^claude-switch use b@x\.com is still running \(started \d+ s ago\)$/));
    sw.exit(0, 1, "", "claude-switch: boom\n");
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult).toMatchObject({ email: "b@x.com", ok: false, text: "claude-switch: boom" }));

    await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
    expect(sw.calls).toEqual([["use", "b@x.com"], ["tick", "--fresh"]]);
    const at = Date.now();
    send({ type: "useAccount", email: "b@x.com", at });
    expect(sw.calls).toHaveLength(2);
    expect(posted[posted.length - 1].usePending).toBeUndefined();
    expect(posted[posted.length - 1].useResult).toMatchObject({ email: "b@x.com", at, ok: false });
    expect(posted[posted.length - 1].useResult.text).toMatch(/^claude-switch tick --fresh is still running \(started \d+ s ago\)$/);
    sw.exit(1, 0, "no switch needed\n");
    await vi.waitFor(() => expect(rec.statusMessages).toContain("claude-switch: no switch needed"));
    for (const child of sw.children) expect(child.kill).not.toHaveBeenCalled();
  });

  it("a claude-switch that cannot be started (ENOENT) is named in the panel and the status bar, and the buttons come back", async () => {
    installSwitchCli(); // present for the gate; the mocked spawn answers ENOENT, as a missing interpreter on its #! line would
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    writePanel(UA, "a@x.com");
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const at = Date.now();
    send({ type: "useAccount", email: "b@x.com", at });
    const text = "could not start claude-switch: ~/.claude/bin/claude-switch or the interpreter on its #! line was not found (ENOENT)";
    await vi.waitFor(() => expect(posted[posted.length - 1].useResult).toEqual({ email: "b@x.com", at, ok: false, text }));
    expect(posted[posted.length - 1].usePending).toBeUndefined();
    await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
    await vi.waitFor(() => expect(rec.statusMessages).toContain(text));
  });

  it("an untagged snapshot of the previous login never shows on the new active card when another window moved the registry", async () => {
    fakeClock();
    seedRegistryOnA(); // the shared live snapshot holds A's 100% without an acct tag (a 2.20.x window wrote it)
    const { posted } = activateWithLimitsView(); // no ~/.claude.json and no panel: only the registry names the login
    await settleAsync();
    const accounts = [{ id: UB, email: "b@x.com", lastSeenTs: 200 }, { id: UA, email: "a@x.com", lastSeenTs: 100 }];
    fs.writeFileSync(`${MON}/accounts.json`, JSON.stringify({ v: 1, activeId: UB, accounts }));
    await vi.advanceTimersByTimeAsync(32_000); // the 30 s registry reload moves activeId to B
    await settleAsync();
    await vi.advanceTimersByTimeAsync(7_000); // a usage poll reads the untagged snapshot
    await settleAsync();
    const last = posted[posted.length - 1];
    expect(card(last, UB).active).toBe(true);
    expect(card(last, UB).gauges[0].pct).toBe(12);
    expect(rec.statusBars[0].text).toContain("$(account) b 12%");
  });

  it("follows a switch another window already wrote to the registry without rewriting the file", async () => {
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const { posted } = activateWithLimitsView();
    await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    await settleAsync();
    const written = JSON.stringify({ v: 1, activeId: UB, accounts: [{ id: UB, email: "b@x.com", lastSeenTs: 777 }, { id: UA, email: "a@x.com", lastSeenTs: 100 }] });
    fs.writeFileSync(`${MON}/accounts.json`, written);
    writeLogin(UB, "b@x.com");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(`${HOME}/.claude.json`, later, later); // a distinct mtime: the identity parse is memoized on it
    rec.commands.get("claudeSessionMonitor.refresh")!(); // skipped while an earlier probe still runs: the next 1.5 s tick follows
    await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).active).toBe(true), { timeout: 3000 });
    expect(fs.readFileSync(`${MON}/accounts.json`, "utf8")).toBe(written);
    expect(debugLog()).toContain("active: b@x.com (acct bbbbbbbb, from claude.json)");
  });

  it("auto-resume follows the active login's own 5h gauge, not the previous login's live poll", async () => {
    vi.useFakeTimers();
    const s5 = (resetInS: number) => [{ key: "session", label: "Session (5h)", pct: 99, resetMs: Date.now() + resetInS * 1000 }];
    const start = async (activeResetS: number, liveResetS: number): Promise<string> => {
      disposeCtx(lastCtx);
      fs.rmSync(MON, { recursive: true, force: true });
      stopAtLimit("limited");
      const accounts = [{ id: UB, email: "b@x.com", lastSeenTs: 200 }, { id: UA, email: "a@x.com", lastSeenTs: 100 }];
      fs.writeFileSync(`${MON}/accounts.json`, JSON.stringify({ v: 1, activeId: UB, accounts }));
      fs.writeFileSync(`${MON}/official-usage.json`, JSON.stringify({ gauges: s5(liveResetS), ts: Date.now() / 1000 - 30, acct: UA })); // still A's live poll
      fs.writeFileSync(snapFile(UB), JSON.stringify({ gauges: s5(activeResetS), ts: Date.now() / 1000 - 60 }));
      lastCtx = mkCtx();
      ext.activate(lastCtx);
      await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate()
      return debugLog();
    };
    rec.config.set("enableClaude", true);
    rec.config.set("autoResumeAfterReset", true);
    expect(await start(600, 1200)).toContain("auto-resume scheduled in 690s"); // 90 s after the reset
    expect(await start(1200, 600)).toContain("auto-resume scheduled in 1290s");
  });

  it("without the claude-switch CLI a leftover panel.json is ignored: no block, badges, merged accounts or simplified cards, and nothing runs claude-switch", async () => {
    const UC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    seedRegistryOnA();
    writeLogin(UB, "b@x.com");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${HOME}/.claude.json`, old, old);
    // Fresher than ~/.claude.json and naming A: with the CLI installed it would keep A active and add C.
    writePanel(UA, "a@x.com", Date.now() / 1000, [{ uuid: UC, email: "c@x.com", rank: 3, needsLogin: true, needsLoginReason: "refresh token revoked" }]);
    const calls: string[][] = [];
    rec.execFileImpl = (args) => {
      if (String(args[0]).endsWith("/.claude/bin/claude-switch")) calls.push(args[1]);
      return false;
    };
    const { posted, send } = activateWithLimitsView();
    await vi.waitFor(() => expect(registry().activeId).toBe(UB));
    expect(debugLog()).toContain("active: b@x.com (acct bbbbbbbb, from claude.json)");
    expect(debugLog()).not.toContain("from panel.json");
    expect(registry().accounts.map((a: { id: string }) => a.id)).not.toContain(UC);
    await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).active).toBe(true));
    const last = posted[posted.length - 1];
    expect(last.switchHtml).toBeUndefined();
    expect(last.switchBadges).toEqual({});
    expect(last.panelFresh).toBe(false);
    expect(last.useEmails).toEqual([]);
    expect(last.providers.some((p: { hdr?: unknown }) => p.hdr)).toBe(false);
    expect(last.resets).toBeUndefined();
    send({ type: "useAccount", email: "a@x.com", at: Date.now() });
    await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
    expect(calls).toEqual([]);
    expect(rec.spawns.filter((a) => String(a[0]).endsWith("/.claude/bin/claude-switch"))).toEqual([]);
  });

  it("without the claude-switch CLI a passive account keeps the extension's own token refresh and no claude-switch directory is created", async () => {
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const expired = JSON.stringify({ accessToken: "at-b", refreshToken: "rt-b", expiresAt: Date.now() - 60_000 });
    const { posted } = activateWithLimitsView({ [`csm.oauth.${UB}`]: expired });
    await vi.waitFor(() => expect(debugLog()).toContain("oauth refresh failed (acct bbbbbbbb, transient)"));
    await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).note).toContain("token expired"));
    expect(debugLog()).not.toContain("claude-switch");
    expect(fs.existsSync(`${HOME}/.claude/state`)).toBe(false);
  });

  it("with the claude-switch CLI a passive account's token is seeded into its vault and the keeper owns the refresh, as before", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true }); // the clock is moved past the seeded token's expiry below
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    // Only a login the profile can confirm is seeded (an expired one cannot be asked about): a live token the profile names B for.
    const live = JSON.stringify({ accessToken: "at-b", refreshToken: "rt-b", expiresAt: Date.now() + 3_600_000 });
    const fetchMock = usageReplies({});
    try {
      const { posted } = activateWithLimitsView({ [`csm.oauth.${UB}`]: live, [`csm.origin.${UB}`]: tokenFingerprint("rt-b")! });
      await vi.waitFor(() => expect(debugLog()).toContain("cli vault seeded (acct bbbbbbbb)"));
      expect(fs.statSync(`${SW}/vault/${UB}.json`).mode & 0o777).toBe(0o600);
      vi.setSystemTime(Date.now() + 2 * 3_600_000); // the seeded token expires before the keeper refreshed it
      await vi.waitFor(() => expect(debugLog()).toContain("acct bbbbbbbb: tokens expired, waiting for claude-switch keeper"), { timeout: 45_000 }); // the next poll, about 1.5 s of real time
      expect(debugLog()).not.toContain("oauth refresh failed");
      await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).note).toBe("waiting for claude-switch keeper"));
      expect(posted[posted.length - 1].switchHtml).toContain("claude-switch: no data (file missing)");
    } finally {
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  // Login ownership (2026-11-27): a login is vaulted, moved or seeded under an account only once api/oauth/profile named that account for it.
  const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
  const loginOf = (tag: string, ms: number) => ({ accessToken: `at-${tag}`, refreshToken: `rt-${tag}`, expiresAt: Date.now() + ms });
  const ownerClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  async function runFor(seconds: number): Promise<void> {
    for (let i = 0; i < seconds; i++) {
      vi.advanceTimersByTime(1000);
      await settleAsync();
    }
  }
  // Capture reads the keychain only on macOS: CI runs on Linux.
  function onMac(): () => void {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    return () => Object.defineProperty(process, "platform", platform);
  }
  // The keychain item `security` reads: Claude Code's current login.
  function keychainHolds(blob: object): void {
    rec.execFileImpl = (args) => {
      if (args[0] !== "security") return false;
      args[args.length - 1](null, JSON.stringify({ claudeAiOauth: blob }), "");
      return true;
    };
  }
  // The profile answers per access token; usage polls answer `usageStatus` (0: network error); anything else fails.
  function profileReplies(answer: (token: string) => { status: number; uuid?: string }, usageStatus = 0): ReturnType<typeof vi.fn> {
    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string, init: any) => {
      const reply = (status: number, body: unknown) => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body });
      if (url === PROFILE) {
        const r = answer(String(init.headers.Authorization).replace(/^Bearer /, ""));
        return reply(r.status, { account: { uuid: r.uuid, email: "x@x.com" }, organization: {} });
      }
      if (usageStatus && url.startsWith("https://api.anthropic.com/api/oauth/usage")) return reply(usageStatus, {});
      throw new Error("mocked");
    });
    return fetchMock;
  }
  const profileCalls = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
    fetchMock.mock.calls.filter((c: unknown[]) => c[0] === PROFILE).map((c: any[]) => c[1].headers.Authorization);
  // SecretStorage over a Map: a test reads what the extension stored and deleted.
  function activateWithVault(secrets: Map<string, string>): any {
    const ctx = mkCtx();
    ctx.workspaceState = { get: (_k: string, def?: unknown) => def, update: () => Promise.resolve() };
    ctx.secrets.get = (k: string) => Promise.resolve(secrets.get(k));
    ctx.secrets.store = vi.fn((k: string, v: string) => {
      secrets.set(k, v);
      return Promise.resolve();
    });
    ctx.secrets.delete = vi.fn((k: string) => {
      secrets.delete(k);
      return Promise.resolve();
    });
    lastCtx = ctx;
    ext.activate(ctx);
    return ctx;
  }
  const storedUnder = (ctx: any, id: string): string[] => ctx.secrets.store.mock.calls.map((c: string[]) => c[0]).filter((k: string) => k.endsWith(id));

  it("the 2026-11-26 incident: B's login in the keychain while ~/.claude.json names A for over 30 s is not vaulted under A, B's entries stay and A's claude-switch entry is untouched", async () => {
    const restore = onMac();
    ownerClock();
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const loginA = loginOf("a", 1_800_000);
    const loginB = loginOf("b", 3_600_000); // fresher than A's claude-switch entry: moved under A it would be seeded over it
    const secrets = new Map<string, string>([
      [`csm.oauth.${UA}`, JSON.stringify(loginA)],
      [`csm.token.${UA}`, "at-a"],
      [`csm.oauth.${UB}`, JSON.stringify(loginB)],
      [`csm.token.${UB}`, "at-b"],
      [`csm.ident.${UB}`, JSON.stringify({ accountUuid: UB, emailAddress: "b@x.com" })],
    ]);
    fs.mkdirSync(`${SW}/vault`, { recursive: true });
    const aFile = `${SW}/vault/${UA}.json`;
    fs.writeFileSync(aFile, JSON.stringify({ claudeAiOauth: loginA, email: "a@x.com" }), { mode: 0o600 });
    const aBefore = fs.readFileSync(aFile, "utf8");
    keychainHolds(loginB); // the switch's rollback failed: the keychain is on B, ~/.claude.json still on A
    const fetchMock = profileReplies((token) => ({ status: 200, uuid: token === "at-b" ? UB : UA }));
    const setupWrites = watchRec.writes.length;
    try {
      const ctx = activateWithVault(secrets);
      await runFor(45);
      expect(debugLog()).toContain("capture: keychain login belongs to acct bbbbbbbb while ~/.claude.json names aaaaaaaa: not vaulted");
      expect(profileCalls(fetchMock)).toContain("Bearer at-b");
      // ~/.claude.json follows to B (the switch completes); A is now a passive account and gets polled.
      writeLogin(UB, "b@x.com");
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(`${HOME}/.claude.json`, later, later);
      await runFor(65);
      expect(registry().activeId).toBe(UB);
      expect(secrets.get(`csm.oauth.${UB}`)).toBe(JSON.stringify(loginB));
      expect(secrets.get(`csm.token.${UB}`)).toBe("at-b");
      expect(secrets.has(`csm.ident.${UB}`)).toBe(true);
      expect(secrets.get(`csm.oauth.${UA}`)).toBe(JSON.stringify(loginA));
      expect(storedUnder(ctx, UA)).toEqual([]);
      expect(ctx.secrets.delete).not.toHaveBeenCalled();
      expect(debugLog()).not.toContain("moved vault entry");
      expect(debugLog()).not.toContain("cli vault seeded (acct aaaaaaaa)");
      expect(fs.readFileSync(aFile, "utf8")).toBe(aBefore);
      expect(watchRec.writes.slice(setupWrites).filter((w) => w.includes(UA) && w.includes("/vault/"))).toEqual([]);
    } finally {
      restore();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  // Over SSH the keychain is closed (`security` exits 36): Claude Code and claude-switch keep the login in this file there.
  it("a poll that shows the active login nearly used up warns, and with autoRotate goes for the account with headroom", async () => {
    const restore = onMac();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    fs.writeFileSync(`${HOME}/.claude/.credentials.json`, JSON.stringify({ claudeAiOauth: { ...loginOf("file", 3_600_000), accountUuid: UA } }), { mode: 0o600 });
    rec.execFileImpl = (args) => {
      if (args[0] !== "security") return false;
      args[args.length - 1](Object.assign(new Error("security failed"), { code: 36 }), "", "");
      return true;
    };
    const fetchMock = usageReplies({});
    const used = (init: any) => (init.headers.Authorization === "Bearer at-file" ? 97 : 12);
    fetchMock.mockImplementation(async (url: string, init: any) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => (url === PROFILE ? { account: { uuid: UB } } : { five_hour: { utilization: used(init), resets_at: null } }) }));
    const errors = vi.spyOn(vscodeWindow, "showErrorMessage"); // the keychain cannot be read: the switch ends in a message
    rec.config.set("autoRotate", true);
    try {
      activateWithLimitsView(passiveB());
      await vi.waitFor(async () => {
        await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
        expect(rec.warningMessages.map(([text]) => text)).toContainEqual(expect.stringContaining("at 97%"));
      });
      await vi.waitFor(async () => {
        await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
        expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^Agent Sessions: /));
      });
    } finally {
      errors.mockRestore();
      restore();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("a keychain this window cannot read: the login in ~/.claude/.credentials.json is used, only when it names the active account", async () => {
    const restore = onMac();
    installSwitchCli();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const fileHolds = (accountUuid: string) =>
      fs.writeFileSync(`${HOME}/.claude/.credentials.json`, JSON.stringify({ claudeAiOauth: { ...loginOf("file", 3_600_000), accountUuid } }), { mode: 0o600 });
    fileHolds(UB);
    rec.execFileImpl = (args) => {
      if (args[0] !== "security") return false;
      args[args.length - 1](Object.assign(new Error("security failed"), { code: 36 }), "", "");
      return true;
    };
    const fetchMock = usageReplies({ five_hour: { utilization: 6, resets_at: null } });
    const sentFile = () => fetchMock.mock.calls.some((c: any[]) => c[1]?.headers?.Authorization === "Bearer at-file");
    try {
      const { posted } = activateWithLimitsView();
      const refresh = () => rec.commands.get("claudeSessionMonitor.refreshUsage")!();
      await vi.waitFor(async () => { await refresh(); expect(debugLog()).toContain("usage: no keychain token (security exit 36)"); });
      expect(sentFile()).toBe(false); // another account's login
      fileHolds(UA);
      await vi.waitFor(async () => { await refresh(); expect(sentFile()).toBe(true); });
      await vi.waitFor(() => expect(card(posted[posted.length - 1], UA).gauges[0].pct).toBe(6)); // the seed had 100
    } finally {
      restore();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("a profile that cannot answer (429) vaults nothing, is asked at most once a minute for the same login, and the first pass after it confirms stores the login", async () => {
    const restore = onMac();
    ownerClock();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const loginA = loginOf("a", 3_600_000);
    keychainHolds(loginA);
    let status = 429;
    const fetchMock = profileReplies(() => ({ status, uuid: UA }));
    const secrets = new Map<string, string>();
    const keychainReads = () => rec.execFiles.filter((a) => a[0] === "security").length;
    try {
      const ctx = activateWithVault(secrets);
      await runFor(25);
      expect(profileCalls(fetchMock)).toEqual(["Bearer at-a"]);
      expect(keychainReads()).toBeLessThanOrEqual(4); // no retry loop: a spinning capture reads the keychain on every 1.5 s tick
      for (let i = 0; i < 3; i++) {
        await rec.commands.get("claudeSessionMonitor.refreshUsage")!(); // forced capture passes inside the minute
        await runFor(8);
      }
      expect(profileCalls(fetchMock)).toHaveLength(1);
      expect(ctx.secrets.store).not.toHaveBeenCalled();
      expect(ctx.secrets.delete).not.toHaveBeenCalled();
      expect(debugLog().match(/capture: could not confirm whose login/g)).toHaveLength(1);
      expect(debugLog()).not.toContain("vault store failed");
      status = 200;
      await runFor(20); // past the minute
      await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
      await runFor(5);
      expect(profileCalls(fetchMock)).toHaveLength(2);
      expect(secrets.get(`csm.oauth.${UA}`)).toBe(JSON.stringify(loginA));
      expect(debugLog()).toContain("capture: vaulted login (acct aaaaaaaa)");
      expect(debugLog().match(/capture: could not confirm whose login/g)).toHaveLength(1);
    } finally {
      restore();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("a passive account whose own vault holds another account's login is never seeded into claude-switch's vault, never refreshed by the extension and not flagged needsLogin", async () => {
    ownerClock();
    installSwitchCli();
    writeLogin(UB, "b@x.com");
    fs.mkdirSync(MON, { recursive: true });
    const accounts = [{ id: UB, email: "b@x.com", lastSeenTs: 100 }, { id: UA, email: "a@x.com", lastSeenTs: 50 }];
    fs.writeFileSync(`${MON}/accounts.json`, JSON.stringify({ v: 1, activeId: UB, accounts }));
    // A's own vault entry holds B's login (what the incident left), 2 min from expiry: our own refresh would be due.
    const secrets = new Map<string, string>([
      [`csm.oauth.${UA}`, JSON.stringify(loginOf("b", 120_000))],
      [`csm.origin.${UA}`, tokenFingerprint("rt-b")!],
      [`csm.token.${UA}`, "at-b"],
    ]);
    const fetchMock = profileReplies((token) => ({ status: 200, uuid: token === "at-b" ? UB : UA }), 401);
    try {
      activateWithVault(secrets);
      await runFor(5);
      expect(debugLog()).toContain("cli vault seed refused (acct aaaaaaaa): login belongs to acct bbbbbbbb");
      await runFor(65);
      await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
      await runFor(5);
      expect(debugLog()).toContain("usage acct aaaaaaaa: token rejected (401)"); // the poll ran, and its 401 did not refresh either
      expect(profileCalls(fetchMock)).toEqual(["Bearer at-b"]);
      expect(debugLog().match(/cli vault seed refused/g)).toHaveLength(1);
      expect(debugLog()).not.toContain("cli vault seeded");
      expect(fs.existsSync(`${SW}/vault/${UA}.json`)).toBe(false);
      expect(fetchMock.mock.calls.filter((c: unknown[]) => c[0] === TOKEN_URL)).toEqual([]);
      expect(debugLog()).not.toContain("oauth refresh");
      expect(registry().accounts.find((a: { id: string }) => a.id === UA).needsLogin).toBeUndefined();
    } finally {
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  // Logins stay on their own computer (2026-12-23): SecretStorage is the VS Code client's, so a Remote-SSH window on a second Mac shares it with
  // the local windows, and refresh tokens rotate: the Mac that refreshes a shared login signs the other one out.
  const windowOn = (remoteName: string | undefined): void => void ((vscodeEnv as { remoteName: string | undefined }).remoteName = remoteName);
  const cliVaultHolds = (id: string, blob: object): string => {
    fs.mkdirSync(`${SW}/vault`, { recursive: true });
    const file = `${SW}/vault/${id}.json`;
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: blob, email: "b@x.com" }), { mode: 0o600 });
    return file;
  };
  const storedAs = (blob: { accessToken: string }, id: string): Array<[string, string]> => [
    [`csm.oauth.${id}`, JSON.stringify(blob)],
    [`csm.token.${id}`, blob.accessToken],
    [`csm.ident.${id}`, JSON.stringify({ accountUuid: id, emailAddress: "b@x.com" })],
  ];
  /** B passive with `secrets` stored, the profile naming B for every login: which tokens the usage polls used and what was refreshed. */
  async function passivePass(secrets: Map<string, string>, remoteName?: string, usageStatus = 401): Promise<{ ctx: any; tokensUsed: string[]; refreshes: unknown[] }> {
    ownerClock();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const fetchMock = profileReplies(() => ({ status: 200, uuid: UB }), usageStatus);
    windowOn(remoteName);
    try {
      const ctx = activateWithVault(secrets);
      await runFor(5);
      await rec.commands.get("claudeSessionMonitor.refreshUsage")!();
      await runFor(70);
      const calls = fetchMock.mock.calls as any[][];
      const usage = calls.filter((c) => String(c[0]).startsWith("https://api.anthropic.com/api/oauth/usage"));
      return { ctx, tokensUsed: usage.map((c) => c[1].headers.Authorization.replace(/^Bearer /, "")), refreshes: calls.filter((c) => c[0] === TOKEN_URL) };
    } finally {
      windowOn(undefined);
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  }

  // A router calls two Macs the same name, and their remote windows share the client's SecretStorage: the pinned name tells them apart.
  it.each([["host", undefined], ["pinned", "m3"]])("a remote window leaves the client's own logins alone: it polls with its Mac's claude-switch login and keeps that one under its own keys (%s name)", async (_name, pinned) => {
    installSwitchCli();
    if (pinned) {
      fs.mkdirSync(`${HOME}/.claude/state/fleet-chat`, { recursive: true });
      fs.writeFileSync(`${HOME}/.claude/state/fleet-chat/host`, `${pinned}\n`);
    }
    const here = loginOf("here", 3_600_000);
    const other = loginOf("other", 6 * 3_600_000); // the client Mac's, with the later expiry
    const file = cliVaultHolds(UB, here);
    const before = fs.readFileSync(file, "utf8");
    const secrets = new Map(storedAs(other, UB));
    const { tokensUsed, refreshes } = await passivePass(secrets, "ssh-remote");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(debugLog()).not.toContain("cli vault seeded");
    expect(refreshes).toEqual([]);
    expect(tokensUsed).toContain("at-here");
    expect(tokensUsed).not.toContain("at-other");
    for (const [k, v] of storedAs(other, UB)) expect(secrets.get(k)).toBe(v);
    expect(JSON.parse(secrets.get(`csm.oauth.${UB}@${pinned ?? os.hostname().toLowerCase()}`)!)).toEqual(here);
  });

  it.each([["with", true], ["without", false]])("a remote window whose Mac has no login of an account neither seeds nor refreshes the client's (%s claude-switch)", async (_name, cli) => {
    if (cli) installSwitchCli();
    const secrets = new Map(storedAs(loginOf("other", 60_000), UB)); // about to expire: a refresh would be due
    const { ctx, tokensUsed, refreshes } = await passivePass(secrets, "ssh-remote");
    expect(fs.existsSync(`${SW}/vault/${UB}.json`)).toBe(false);
    expect(refreshes).toEqual([]);
    expect(tokensUsed).toEqual([]);
    expect(ctx.secrets.store).not.toHaveBeenCalled();
  });

  it("on a second Mac (claude-switch's vault-own) the usage poll takes the login from there and seeds nothing, neither into it nor into vault/", async () => {
    installSwitchCli();
    fs.mkdirSync(`${SW}/vault-own`, { recursive: true });
    fs.writeFileSync(`${SW}/config.json`, JSON.stringify({ stores: "both", role: "second" }));
    const file = `${SW}/vault-own/${UB}.json`;
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: loginOf("here", 3_600_000), email: "b@x.com" }), { mode: 0o600 });
    const foreign = cliVaultHolds(UB, loginOf("other", 5 * 3_600_000)); // the other Mac's, left in the old folder
    const before = [file, foreign].map((f) => fs.readFileSync(f, "utf8"));
    try {
      const { tokensUsed, refreshes } = await passivePass(new Map());
      expect(tokensUsed).toContain("at-here");
      expect(tokensUsed).not.toContain("at-other");
      expect(refreshes).toEqual([]);
      expect([file, foreign].map((f) => fs.readFileSync(f, "utf8"))).toEqual(before);
    } finally {
      fs.rmSync(`${SW}/config.json`);
      fs.rmSync(`${SW}/vault-own`, { recursive: true });
    }
  });

  it("on a second Mac a newer login stored here is read, never seeded: claude-switch captures logins itself", async () => {
    installSwitchCli();
    fs.mkdirSync(`${SW}/vault-own`, { recursive: true });
    fs.writeFileSync(`${SW}/config.json`, JSON.stringify({ stores: "both", role: "second" }));
    const file = `${SW}/vault-own/${UB}.json`;
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: loginOf("here", 3_600_000), email: "b@x.com" }), { mode: 0o600 });
    const before = fs.readFileSync(file, "utf8");
    try {
      const { tokensUsed, refreshes } = await passivePass(new Map([...storedAs(loginOf("newer", 6 * 3_600_000), UB), [`csm.origin.${UB}`, tokenFingerprint("rt-newer")!]]));
      expect(tokensUsed).toContain("at-newer");
      expect(refreshes).toEqual([]);
      expect(debugLog()).not.toContain("cli vault seeded");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    } finally {
      fs.rmSync(`${SW}/config.json`);
      fs.rmSync(`${SW}/vault-own`, { recursive: true });
    }
  });

  it("a local window does not seed a stored login another computer's window left there: the login of claude-switch's vault replaces it", async () => {
    installSwitchCli();
    const here = loginOf("here", 3_600_000);
    const file = cliVaultHolds(UB, here);
    const before = fs.readFileSync(file, "utf8");
    // Marked as this Mac's earlier login, then overwritten by a build that knew no marks.
    const secrets = new Map<string, string>([...storedAs(loginOf("other", 6 * 3_600_000), UB), [`csm.origin.${UB}`, tokenFingerprint("rt-earlier")!]]);
    const { refreshes } = await passivePass(secrets);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(debugLog()).not.toContain("cli vault seeded");
    expect(debugLog().match(/stored login of acct bbbbbbbb is not known to be this computer's/g)).toHaveLength(1);
    expect(refreshes).toEqual([]);
    expect(JSON.parse(secrets.get(`csm.oauth.${UB}`)!)).toEqual(here);
    expect(secrets.get(`csm.origin.${UB}`)).toBe(tokenFingerprint("rt-here"));
  });

  it("with claude-switch a stored login neither marked nor in its vault is not seeded and not refreshed, not even after a 401", async () => {
    installSwitchCli();
    const { tokensUsed, refreshes } = await passivePass(new Map(storedAs(loginOf("other", 60_000), UB)));
    expect(tokensUsed).toContain("at-other"); // the poll ran and was rejected; reading usage rotates nothing
    expect(fs.existsSync(`${SW}/vault/${UB}.json`)).toBe(false);
    expect(refreshes).toEqual([]);
  });

  it.each([["marked as this computer's", true], ["of unknown origin", false]])("with claude-switch a switch to a stored login %s: into the keychain only when it is this computer's", async (_name, marked) => {
    installSwitchCli();
    const restore = onMac();
    keychainHolds(loginOf("a", 3_600_000));
    const errors = vi.spyOn(vscodeWindow, "showErrorMessage");
    const keychainWrites = () => rec.execFiles.filter((a) => a[0] === "security" && a[1][0] === "add-generic-password").length;
    const writesBefore = keychainWrites();
    try {
      const secrets = new Map([...storedAs(loginOf("a", 3_600_000), UA), ...storedAs(loginOf("b", 6 * 3_600_000), UB)]);
      if (marked) secrets.set(`csm.origin.${UB}`, tokenFingerprint("rt-b")!);
      await passivePass(secrets, undefined, 200);
      await rec.commands.get("claudeSessionMonitor.switchToBestAccount")!();
      expect(keychainWrites() - writesBefore).toBe(marked ? 1 : 0);
      expect(errors.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("may belong to another computer"))).toHaveLength(marked ? 0 : 1);
    } finally {
      errors.mockRestore();
      restore();
    }
  });

  it("the active login an older build stored gets its mark once the profile confirms it, and is not asked about again", async () => {
    const restore = onMac();
    ownerClock();
    seedRegistryOnA();
    writeLogin(UA, "a@x.com");
    const loginA = loginOf("a", 6 * 3_600_000);
    keychainHolds(loginA);
    const secrets = new Map<string, string>([[`csm.oauth.${UA}`, JSON.stringify(loginA)], [`csm.token.${UA}`, "at-a"]]);
    const fetchMock = profileReplies(() => ({ status: 200, uuid: UA }));
    try {
      activateWithVault(secrets);
      await runFor(10);
      expect(secrets.get(`csm.origin.${UA}`)).toBe(tokenFingerprint("rt-a"));
      expect(secrets.get(`csm.oauth.${UA}`)).toBe(JSON.stringify(loginA));
      await runFor(130);
      expect(profileCalls(fetchMock)).toHaveLength(1);
    } finally {
      restore();
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });
});

describe("a session's tab: shown by its index, typed into only when it is the one match", () => {
  const FOCUS = [
    "workbench.action.focusFirstEditorGroup",
    "workbench.action.focusSecondEditorGroup",
    "workbench.action.focusThirdEditorGroup",
  ];
  type FakeTab = { label: string; isActive: boolean };
  type FakeGroup = { viewColumn: number; isActive: boolean; tabs: FakeTab[]; activeTab: FakeTab | undefined };
  const restorers: Array<() => void> = [];
  let vscodeApi: any; // the vscode mock, resolved before a test turns on fake timers
  beforeEach(async () => {
    vscodeApi ??= await import("vscode");
  });
  afterEach(() => {
    for (const restore of restorers.splice(0)) restore();
  });

  /**
   * Editor groups listed in creation order (tabGroups.all) with VS Code's command
   * semantics: focus…EditorGroup picks the group at its screen slot (viewColumn),
   * openEditorAtIndex shows a tab of the active group (the index as argument, or
   * 1-9 in the command name), nextEditorInGroup the tab after the active one.
   * Every tab that becomes active is recorded as shown; the first group is active.
   */
  function fakeEditor(layout: Array<{ viewColumn: number; labels: string[] }>, claudeTabs: readonly string[] = []) {
    const vscode = vscodeApi;
    const tabGroups = vscode.window.tabGroups;
    const saved = { all: tabGroups.all, active: tabGroups.activeTabGroup };
    const groups: FakeGroup[] = layout.map(({ viewColumn, labels }) => {
      // A label in `claudeTabs` is a Claude Code panel (webview view type claudeVSCodePanel).
      const tabs = labels.map((label, i) => ({
        label,
        isActive: i === 0,
        ...(claudeTabs.includes(label) ? { input: new vscode.TabInputWebview("mainThreadWebview-claudeVSCodePanel") } : {}),
      }));
      return { viewColumn, isActive: false, tabs, activeTab: tabs[0] };
    });
    const shown: string[] = [];
    const calls: string[] = [];
    const focus = (g: FakeGroup): void => {
      for (const x of groups) x.isActive = x === g;
      tabGroups.activeTabGroup = g;
    };
    const show = (g: FakeGroup, i: number): void => {
      const tab = g.tabs[i];
      if (!tab) return;
      for (const t of g.tabs) t.isActive = t === tab;
      g.activeTab = tab;
      shown.push(tab.label);
    };
    tabGroups.all = groups;
    focus(groups[0]);
    const exec = vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (id: any, ...args: any[]) => {
      if (!String(id).startsWith("workbench.action.")) return undefined;
      calls.push([id, ...args].join(" "));
      const g: FakeGroup = tabGroups.activeTabGroup;
      const slot = FOCUS.indexOf(id);
      const named = /^workbench\.action\.openEditorAtIndex(\d)$/.exec(id);
      if (slot >= 0) {
        const target = groups.find((x) => x.viewColumn === slot + 1);
        if (target) focus(target);
      } else if (id === "workbench.action.openEditorAtIndex") show(g, args[0]);
      else if (named) show(g, Number(named[1]) - 1);
      else if (id === "workbench.action.nextEditorInGroup") show(g, g.tabs.indexOf(g.activeTab!) + 1);
      return undefined;
    });
    restorers.push(() => {
      exec.mockRestore();
      tabGroups.all = saved.all;
      tabGroups.activeTabGroup = saved.active;
    });
    return { groups, shown, calls, activeLabel: (): string | undefined => tabGroups.activeTabGroup.activeTab?.label };
  }

  /** A your-turn Claude session titled `title` (its ai-title); `lastPrompt` adds a last-prompt line. */
  function seedSession(sid: string, title: string, lastPrompt?: string): void {
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const dir = `${HOME}/.claude/projects/-repo`;
    const mon = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(mon, { recursive: true });
    const tx = `${dir}/${sid}.jsonl`;
    const lines: object[] = [
      { type: "ai-title", aiTitle: title },
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: lastPrompt ?? title }] }, timestamp: iso(now - 40) },
      { type: "assistant", message: { id: `m-${sid}`, content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }, timestamp: iso(now - 30) },
    ];
    if (lastPrompt) lines.push({ type: "last-prompt", lastPrompt });
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(`${mon}/${sid}.json`, JSON.stringify({ session_id: sid, provider: "claude", state: "idle", ts: now - 35, cwd: "/repo", transcript_path: tx }));
  }

  /** Records information messages and the typing sweep's "about to type" modal, which is answered with Start typing. */
  function recordMessages() {
    const vscode = vscodeApi;
    const infos: string[] = [];
    const sweeps: string[] = [];
    const info = vi.spyOn(vscode.window, "showInformationMessage").mockImplementation(async (msg: any) => {
      infos.push(String(msg));
      return undefined;
    });
    const warn = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async (msg: any) => {
      if (!String(msg).includes("about to type")) return undefined;
      sweeps.push(String(msg));
      return "Start typing";
    });
    restorers.push(() => {
      info.mockRestore();
      warn.mockRestore();
    });
    return { infos, sweeps };
  }

  /** Answers osascript like a frontmost VS Code and records the active tab's label at every keystroke run. */
  function recordTyping(e: { activeLabel(): string | undefined }): Array<string | undefined> {
    const typedInto: Array<string | undefined> = [];
    rec.execFileImpl = (args) => {
      if (args[0] !== "osascript") return false;
      const lines = args[1] as string[];
      const keystroke = lines.some((line) => line.startsWith("keystroke "));
      // The focus read before every chunk and before Enter (keystrokeTyping.ts): the Claude Code prompt input is focused.
      const readsFocus = lines.some((line) => line.includes("AXFocusedUIElement"));
      if (keystroke) typedInto.push(e.activeLabel());
      args[args.length - 1](null, keystroke || lines.some((line) => line === "key code 36" || line.includes("key code 36")) ? "typed" : readsFocus ? "com.microsoft.VSCode\nAXTextArea\nMessage input" : "", "");
      return true;
    };
    return typedInto;
  }

  const BILLING_EU = "Refactor the billing module for EU";
  const BILLING_US = "Refactor the billing module for US";
  const AUTH = "Continue the refactor of the auth layer";
  const NOTES = "Write the release notes for 2.39";
  // Claude Code's tab labels for them: the first 24 characters and an ellipsis.
  const BILLING_TAB = "Refactor the billing mod…";
  const AUTH_TAB = "Continue the refactor of…";
  const NOTES_TAB = "Write the release notes …";

  it("a click shows the session's tab past the ninth by its index, in the group at its on-screen slot", async () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    // tabGroups.all is creation order: the middle group was split off after the one to its right.
    const files = Array.from({ length: 15 }, (_, i) => `file-${i}.ts`);
    const e = fakeEditor([
      { viewColumn: 1, labels: ["notes.md"] },
      { viewColumn: 3, labels: ["right.md", "spec.md"] },
      { viewColumn: 2, labels: [...files, "Review the payment retri…", "file-16.ts"] },
    ]);
    const title = "Review the payment retries flow";
    rec.commands.get("claudeSessionMonitor.openSession")!({ provider: "claude", sessionId: "pay", title, matchLabels: [title] });
    await vi.waitFor(() => expect(e.shown).not.toHaveLength(0));
    await settleAsync();
    expect(e.calls).toEqual(["workbench.action.focusSecondEditorGroup", "workbench.action.openEditorAtIndex 15"]);
    expect(e.shown).toEqual(["Review the payment retri…"]);
  });

  it("the typing sweep types only into the one tab that matches: two titles sharing 24 characters and a \"continue\" prompt get nothing", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("eu", BILLING_EU);
    seedSession("us", BILLING_US);
    seedSession("flaky", "Fix the flaky login test", "continue");
    seedSession("auth", AUTH);
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    // The billing tab names both billing sessions; the auth tab loosely starts with "continue", the flaky session's last prompt.
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", BILLING_TAB, AUTH_TAB, NOTES_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    expect(rec.active.busy()).toEqual([]);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    expect(rec.active.busy()).toEqual(["typing sweep"]); // no other build takes over now
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.sweeps).toEqual([expect.stringContaining("for 2 session(s)")]);
    expect([...typedInto].sort()).toEqual([AUTH_TAB, NOTES_TAB]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 2, skipped 0.");
    expect(rec.active.busy()).toEqual([]);
  });

  it("turning Claude off stops a running sweep without a message and empties the list at once, not at the next poll", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const updates: any[] = [];
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.view").p.resolveWebviewView(
      webviewView({ onDidReceiveMessage: () => ({ dispose() {} }), postMessage: (m: any) => updates.push(m) }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(typedInto).toHaveLength(1);
    expect(updates.at(-1).groups).not.toEqual([]);

    rec.config.set("enableClaude", false);
    fireConfigurationChange("claudeSessionMonitor.enableClaude");
    await vi.advanceTimersByTimeAsync(0);
    expect(updates.at(-1)).toMatchObject({ groups: [], emptyMessage: "Both providers are disabled. Enable Claude or Codex in Settings." });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(typedInto).toHaveLength(1);
    expect(ui.infos.filter((m) => m.includes("stopped"))).toEqual([]);
  });

  it("the typing sweep queues only this window's sessions and skips one whose tab closed before its turn, without a prompt", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    seedSession("elsewhere", "Plan the quarterly roadmap review"); // its tab is in another window
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ui.sweeps).toEqual([expect.stringContaining("for 2 session(s)")]);
    expect(typedInto).toHaveLength(1);
    const g = e.groups[0];
    g.tabs = g.tabs.filter((t) => t.label === "notes.md" || t.label === typedInto[0]); // the other session's tab is closed
    await vi.advanceTimersByTimeAsync(10_000);
    expect(typedInto).toHaveLength(1);
    expect(ui.infos.filter((m) => m.includes("has no open tab"))).toEqual([]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 1.");
  });

  /** Answers ioreg with an HIDIdleTime of `idleMs()` milliseconds, on top of the answers already set (recordTyping). */
  function answerIdle(idleMs: () => number): void {
    const inner = rec.execFileImpl;
    rec.execFileImpl = (args) => {
      if (args[0] !== "ioreg") return inner?.(args) ?? false;
      args[args.length - 1](null, `"HIDIdleTime" = ${Math.round(idleMs() * 1e6)}`, "");
      return true;
    };
  }

  /** The idle time is read on macOS only. */
  function onMacOS(): void {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    restorers.push(() => Object.defineProperty(process, "platform", platform));
  }

  /** Two sessions with open tabs, the sweep's messages and typing recorded, input idle for `idleMs()`. */
  async function idleSweepSetup(idleMs: () => number) {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    answerIdle(idleMs);
    onMacOS();
    return { ui, typedInto };
  }

  it("with nobody at the keyboard for 20 s the typing sweep starts without the confirmation", async () => {
    const { ui, typedInto } = await idleSweepSetup(() => 60_000);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.sweeps).toEqual([]);
    expect(ui.infos).toContainEqual(expect.stringContaining("you were away, so resume started without asking"));
    expect([...typedInto].sort()).toEqual([AUTH_TAB, NOTES_TAB]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 2, skipped 0.");
  });

  it("with the keyboard used in the last 20 s the typing sweep still asks first", async () => {
    const { ui, typedInto } = await idleSweepSetup(() => 5_000);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.sweeps).toEqual([expect.stringContaining("for 2 session(s)")]);
    expect(ui.infos.filter((m) => m.includes("you were away"))).toEqual([]);
    expect(typedInto).toHaveLength(2);
  });

  /** The window is a Remote-SSH one until the test ends; the returned function changes its state and fires the event. */
  function remoteWindow(): (state: { focused: boolean; active: boolean }) => void {
    const { env, window } = vscodeApi;
    const saved = window.state;
    env.remoteName = "ssh-remote";
    restorers.push(() => {
      env.remoteName = undefined;
      window.state = saved;
    });
    return (state) => {
      window.state = state;
      for (const listener of rec.windowListeners) listener();
    };
  }
  const ioregReads = (): number => rec.execFiles.filter((args) => args[0] === "ioreg").length;

  it("in a remote window the idle time is the window's own, not the ioreg one of the computer the extension host runs on", async () => {
    const setWindow = remoteWindow();
    const { ui } = await idleSweepSetup(() => 60_000); // nobody types on the remote computer
    setWindow({ focused: true, active: false }); // the user types in a Claude Code tab
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.sweeps).toEqual([expect.stringContaining("for 2 session(s)")]);
    expect(ui.infos.filter((m) => m.includes("you were away"))).toEqual([]);

    setWindow({ focused: false, active: false });
    await vi.advanceTimersByTimeAsync(20_000);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ui.sweeps).toHaveLength(1);
    expect(ui.infos).toContainEqual(expect.stringContaining("you were away, so resume started without asking"));
    expect(ioregReads()).toBe(0);
  });

  it("in a remote window the restart guard still reads ioreg", async () => {
    vi.useFakeTimers();
    remoteWindow();
    onMacOS();
    answerIdle(() => 60_000);
    rec.config.set("restartGuard", true);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(100);
    expect(ioregReads()).toBe(1); // idle for 2 s already: the guard does not wait for the window to lose the focus
  });

  it("a sweep started with nobody at the keyboard waits while it is used and goes on once it is idle again", async () => {
    let idle = 60_000;
    const { ui, typedInto } = await idleSweepSetup(() => idle);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(typedInto).toHaveLength(1);
    idle = 1_000; // someone is back at the keyboard
    await vi.advanceTimersByTimeAsync(60_000);
    expect(typedInto).toHaveLength(1);
    idle = 60_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(typedInto).toHaveLength(2);
    expect(ui.sweeps).toEqual([]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 2, skipped 0.");
  });

  it("auto-resume after a limit reset stays silent in a window without the sessions' tabs and sweeps only this window's", async () => {
    vi.useFakeTimers();
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    for (const sid of ["notes", "auth"]) stopAtLimit(sid);
    const gauge = { key: "session", label: "Session", pct: 99, resetMs: Date.now() + 10_000 };
    fs.writeFileSync(`${HOME}/.claude/session-monitor/official-usage.json`, JSON.stringify({ gauges: [gauge], ts: Date.now() / 1000 }));
    rec.config.set("autoResumeAfterReset", true);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md"] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    await vi.advanceTimersByTimeAsync(120_000); // the sweep is due 90 s after the reset
    expect(ui.infos.filter((m) => m.includes("auto resume"))).toEqual([]);
    expect(ui.sweeps).toEqual([]);

    e.groups[0].tabs.push({ label: NOTES_TAB, isActive: false }); // the notes session's tab opens in this window
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ui.infos).toContain("Claude Sessions: limit reset — starting auto resume sweep.");
    expect(ui.sweeps).toEqual([expect.stringContaining("for 1 session(s)")]);
    expect(typedInto).toEqual([NOTES_TAB]);
  });

  /** Both sessions' tabs in this window, the notes session stopped by a limit that resets in 10 s, auto-resume on. */
  function limitResetSetup() {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    stopAtLimit("notes");
    const gauge = { key: "session", label: "Session", pct: 99, resetMs: Date.now() + 10_000 };
    fs.writeFileSync(`${HOME}/.claude/session-monitor/official-usage.json`, JSON.stringify({ gauges: [gauge], ts: Date.now() / 1000 }));
    rec.config.set("autoResumeAfterReset", true);
  }

  it("auto-resume types only into the session the limit stopped, never into one that finished its turn", async () => {
    limitResetSetup();
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const typedInto = recordTyping(fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]));
    const ui = recordMessages();
    await vi.advanceTimersByTimeAsync(160_000);
    expect(typedInto).toEqual([NOTES_TAB]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 0.");
  });

  it("auto-resume after the 5-hour reset types nothing into a session the weekly or a model's limit stopped", async () => {
    limitResetSetup();
    stopAtLimit("auth", "You've hit your weekly limit · resets Dec 23 at 7am (Europe/Istanbul)");
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const typedInto = recordTyping(fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]));
    const ui = recordMessages();
    await vi.advanceTimersByTimeAsync(160_000);
    expect(typedInto).toEqual([NOTES_TAB]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 0.");
  });

  it("auto-resume with only a model's limit in the list starts no sweep", async () => {
    limitResetSetup();
    seedSession("notes", NOTES);
    stopAtLimit("notes", "You've hit your Fable limit · resets Dec 21 at 4pm (Europe/Istanbul). Switch to another model to continue.");
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const typedInto = recordTyping(fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]));
    const ui = recordMessages();
    await vi.advanceTimersByTimeAsync(160_000);
    expect(typedInto).toEqual([]);
    expect(ui.infos.filter((m) => m.includes("auto resume"))).toEqual([]);
  });

  it("auto-resume with nobody limited starts no sweep, the 5h window at 99% or not", async () => {
    limitResetSetup();
    seedSession("notes", NOTES); // its turn ended normally after all
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const typedInto = recordTyping(fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]));
    const ui = recordMessages();
    await vi.advanceTimersByTimeAsync(160_000);
    expect(typedInto).toEqual([]);
    expect(ui.infos.filter((m) => m.includes("auto resume"))).toEqual([]);
  });

  it("auto-resume skips a queued session that continued on its own before its turn", async () => {
    limitResetSetup();
    stopAtLimit("auth");
    rec.config.set("resumeStaggerSeconds", 30);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const typedInto = recordTyping(fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]));
    const ui = recordMessages();
    await vi.advanceTimersByTimeAsync(105_000); // the sweep starts 90 s after the reset
    expect(typedInto).toHaveLength(1);
    const [sid, title] = typedInto[0] === NOTES_TAB ? ["auth", AUTH] : ["notes", NOTES];
    seedSession(sid, title); // continuity's message reached it first
    await vi.advanceTimersByTimeAsync(60_000);
    expect(typedInto).toHaveLength(1);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 1.");
  });

  it("auto-resume runs once per reset: a sweep still waiting for its confirmation is not re-armed every refresh", async () => {
    vi.useFakeTimers();
    seedSession("notes", NOTES);
    stopAtLimit("notes");
    const gauge = { key: "session", label: "Session", pct: 99, resetMs: Date.now() + 10_000 };
    fs.writeFileSync(`${HOME}/.claude/session-monitor/official-usage.json`, JSON.stringify({ gauges: [gauge], ts: Date.now() / 1000 }));
    rec.config.set("autoResumeAfterReset", true);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB] }]);
    const vscode = vscodeApi;
    const modals: string[] = [];
    const warn = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation((msg: any) => {
      if (String(msg).includes("about to type")) modals.push(String(msg));
      return new Promise(() => {}); // nobody answers it
    });
    restorers.push(() => warn.mockRestore());
    await vi.advanceTimersByTimeAsync(110_000); // the sweep is due 90 s after the reset
    expect(modals).toHaveLength(1);
    const scheduled = () => fs.readFileSync(`${HOME}/.claude/session-monitor/csm-debug.log`, "utf8").split("auto-resume scheduled").length - 1;
    const afterFire = scheduled();
    await vi.advanceTimersByTimeAsync(120_000); // two minutes of 5 s refreshes
    expect(scheduled()).toBe(afterFire);
    expect(modals).toHaveLength(1);
    expect(rec.active.busy()).toContain("typing sweep");
    expect(rec.kept.sweptReset.fireAt).toBeGreaterThan(0);
    disposeCtx(lastCtx);
    expect(rec.kept.sweptReset.fireAt).toBe(0); // still unanswered: the build that takes over sweeps for this reset
  });

  /**
   * Answers osascript like a frontmost VS Code, the Claude prompt focused while `prompt()` and else an element of role
   * `other` ("": no element, VS Code's accessibility tree is off), and names each run: activate, focus check, type,
   * return, tree on (the request for the accessibility tree, answered with VS Code's pid), tree off.
   */
  function recordOsascript(prompt: () => boolean = () => true, other = "AXGroup"): string[] {
    const steps: string[] = [];
    rec.execFileImpl = (args) => {
      if (args[0] !== "osascript") return false;
      const lines = args[1] as string[];
      const type = lines.some((line) => line.startsWith("keystroke "));
      const enter = lines.some((line) => line.includes("key code 36"));
      const focusRead = lines.some((line) => line.includes("AXFocusedUIElement"));
      const activate = lines.some((line) => line.includes("to activate"));
      const tree = lines.find((line) => line.includes("AXManualAccessibility"));
      const treeStep = tree?.endsWith("to true") ? "tree on" : tree?.endsWith("to false") ? "tree off" : undefined;
      const step = type ? "type" : enter ? "return" : focusRead ? "focus check" : activate ? "activate" : treeStep;
      if (step) steps.push(step);
      const focused = prompt() ? "com.microsoft.VSCode\nAXTextArea\nMessage input" : `com.microsoft.VSCode\n${other}\n`;
      args[args.length - 1](null, type || enter ? "typed" : focusRead ? focused : treeStep === "tree on" ? "4242" : "", "");
      return true;
    };
    return steps;
  }

  it("typing shows the session's tab by its index, also when it is active, and types only after the prompt focus check; claude-vscode.focus is never called", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: [NOTES_TAB, "notes.md"] }]); // the session's tab is the active one
    const ui = recordMessages();
    const steps = recordOsascript();
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(e.calls).toEqual(["workbench.action.focusFirstEditorGroup", "workbench.action.openEditorAtIndex 0"]);
    expect(vi.mocked(vscodeApi.commands.executeCommand).mock.calls.map((c: any[]) => c[0])).not.toContain("claude-vscode.focus");
    expect(steps).toEqual(["activate", "focus check", "type", "focus check", "return"]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 0.");
    expect(debugLog()).toContain("typing resume claude:notes: prompt already focused");
  });

  const debugLog = (): string => {
    const file = `${HOME}/.claude/session-monitor/csm-debug.log`;
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  const focusCommands = (): number =>
    vi.mocked(vscodeApi.commands.executeCommand).mock.calls.filter((c: any[]) => c[0] === "claude-vscode.focus").length;

  /** One session whose Claude panel is the active tab of the only group, typed into by Resume All; `prompt` gets the osascript runs so far. */
  async function sweepOneClaudeTab(prompt: (steps: string[]) => boolean, other?: string) {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: [NOTES_TAB, "notes.md"] }], [NOTES_TAB]);
    const ui = recordMessages();
    const steps: string[] = recordOsascript(() => prompt(steps), other);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(45_000); // two tries with every wait used up fit
    return { e, ui, steps };
  }

  it("the prompt not focused after the tab is shown: Claude Code's focus command runs once, the tab's group is focused again and typing follows", async () => {
    const { e, ui, steps } = await sweepOneClaudeTab(() => focusCommands() > 0);
    expect(focusCommands()).toBe(1);
    expect(e.calls).toEqual(["workbench.action.focusFirstEditorGroup", "workbench.action.openEditorAtIndex 0", "workbench.action.focusFirstEditorGroup"]);
    expect(steps).toEqual(["activate", "focus check", "focus check", "type", "focus check", "return"]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 0.");
    expect(debugLog()).toContain("typing resume claude:notes: prompt focused after claude-vscode.focus");
  });

  it("the focus command never runs while a text editor is active (its selection would become an @-mention): the session is skipped", async () => {
    const window = vscodeApi.window;
    window.activeTextEditor = { selection: { isEmpty: false } };
    try {
      const { ui, steps } = await sweepOneClaudeTab(() => false);
      expect(focusCommands()).toBe(0);
      expect(steps).toEqual(["activate", "focus check", "activate", "focus check"]); // its two tries
      expect(ui.infos).toContain("Claude Sessions: resume done · typed 0, skipped 1.");
      expect(debugLog()).toContain("typing resume claude:notes: skipped (not-prompt: ");
      expect(debugLog()).toContain("claude-vscode.focus not run: a text editor is active)");
    } finally {
      window.activeTextEditor = undefined;
    }
  });

  it("the prompt still not focused 4 s after the focus command: nothing is typed, the session gets one more try and is then skipped", async () => {
    const { e, ui, steps } = await sweepOneClaudeTab(() => false);
    expect(focusCommands()).toBe(2); // once per try
    expect(e.shown).toEqual([NOTES_TAB, NOTES_TAB]);
    expect(steps.filter((s) => s !== "focus check")).toEqual(["activate", "activate"]);
    expect(steps.filter((s) => s === "focus check")).toHaveLength(2 * (2 + 4_000 / 250)); // per try: the first check, then every 250 ms for 4 s after the command
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 0, skipped 1.");
    expect(debugLog()).toContain("typing resume claude:notes: skipped after claude-vscode.focus (not-prompt: ");
    expect(debugLog()).toContain("typing resume claude:notes (second try): skipped after claude-vscode.focus (not-prompt: ");
  });

  it("no element focused because VS Code's accessibility tree is off: the sweep asks for it, types once the prompt input shows as focused and withdraws the request", async () => {
    let askedAt: number | undefined;
    const { ui, steps } = await sweepOneClaudeTab((ran) => {
      if (ran.includes("tree on")) askedAt ??= Date.now();
      return askedAt !== undefined && Date.now() - askedAt >= 3_000; // the tree is there 3 s after the request
    }, "");
    expect(focusCommands()).toBe(0);
    expect(steps.slice(0, 4)).toEqual(["activate", "focus check", "tree on", "focus check"]);
    expect(steps.filter((s) => s !== "focus check")).toEqual(["activate", "tree on", "type", "return", "tree off"]);
    expect(steps.indexOf("type") - steps.indexOf("tree on")).toBeGreaterThan(3_000 / 250);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 0.");
    expect(debugLog()).toContain("typing resume claude:notes: prompt focused after asking VS Code for its accessibility tree");
  });

  /**
   * Two sessions' Claude panels swept by Resume All. The panel the sweep shows first has its prompt input focused only
   * while `focused(n)`, n counting how often it was shown; the other one's always is.
   */
  async function sweepTwoClaudeTabs(focused: (shown: number) => boolean) {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }], [NOTES_TAB, AUTH_TAB]);
    const ui = recordMessages();
    recordOsascript(() => e.activeLabel() !== e.shown[0] || focused(e.shown.filter((label) => label === e.shown[0]).length));
    const answer = rec.execFileImpl!;
    const typedInto: Array<string | undefined> = [];
    rec.execFileImpl = (args) => {
      if (args[0] === "osascript" && (args[1] as string[]).some((line) => line.startsWith("keystroke "))) typedInto.push(e.activeLabel());
      return answer(args);
    };
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(45_000);
    const key = `claude:${e.shown[0] === NOTES_TAB ? "notes" : "auth"}`;
    return { e, ui, typedInto, key };
  }

  it("a session whose prompt input never gets the focus is tried once more after the rest of the queue, then counted as skipped", async () => {
    const { e, ui, typedInto, key } = await sweepTwoClaudeTabs(() => false);
    const [first, second] = e.shown;
    expect(new Set([first, second])).toEqual(new Set([NOTES_TAB, AUTH_TAB]));
    expect(e.shown).toEqual([first, second, first]);
    expect(typedInto).toEqual([second]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 1, skipped 1.");
    expect(debugLog()).toContain(`typing resume ${key}: skipped after claude-vscode.focus (not-prompt: `);
    expect(debugLog()).toContain(`typing resume ${key} (second try): skipped after claude-vscode.focus (not-prompt: `);
  });

  it("a session skipped for the focus whose prompt input has it on the second try is typed into and counted as typed", async () => {
    const { e, ui, typedInto, key } = await sweepTwoClaudeTabs((shown) => shown > 1);
    const [first, second] = e.shown;
    expect(e.shown).toEqual([first, second, first]);
    expect(typedInto).toEqual([second, first]);
    expect(ui.infos).toContain("Claude Sessions: resume done · typed 2, skipped 0.");
    expect(debugLog()).toContain(`typing resume ${key} (second try): prompt already focused`);
  });

  it("with tabAutomation off, Resume All shows no tab and types nothing", async () => {
    vi.useFakeTimers();
    rec.config.set("tabAutomation", false);
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.sweeps).toEqual([]);
    expect(e.calls).toEqual([]);
    expect(typedInto).toEqual([]);
    expect(ui.infos).toContain("Claude Sessions: resume is off: tab automation is off.");
  });

  it("turning tabAutomation off stops a running sweep at once: the next session gets nothing", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(typedInto).toHaveLength(1);
    rec.config.set("tabAutomation", false);
    fireConfigurationChange("claudeSessionMonitor.tabAutomation");
    expect(ui.infos).toContain("Claude Sessions: resume stopped: tab automation is off.");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(typedInto).toHaveLength(1);
    expect(e.calls.filter((c) => c.startsWith("workbench.action.openEditorAtIndex"))).toHaveLength(1);
  });

  it("a running sweep holds the window's own reload back; closing the window stops it: the next session gets nothing", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    recordMessages();
    const typedInto = recordTyping(e);
    expect(rec.reloadDeps.busy()).toBe(false);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(typedInto).toHaveLength(1);
    expect(rec.reloadDeps.busy()).toBe(true);
    disposeCtx(lastCtx);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(typedInto).toHaveLength(1);
  });

  it("turning autoResumeAfterReset off stops the running auto-resume sweep", async () => {
    vi.useFakeTimers();
    rec.config.set("resumeStaggerSeconds", 5);
    seedSession("notes", NOTES);
    seedSession("auth", AUTH);
    for (const sid of ["notes", "auth"]) stopAtLimit(sid);
    const gauge = { key: "session", label: "Session", pct: 99, resetMs: Date.now() + 10_000 };
    fs.writeFileSync(`${HOME}/.claude/session-monitor/official-usage.json`, JSON.stringify({ gauges: [gauge], ts: Date.now() / 1000 }));
    rec.config.set("autoResumeAfterReset", true);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB, AUTH_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    await vi.advanceTimersByTimeAsync(102_000); // the sweep starts 90 s after the reset
    expect(ui.infos).toContain("Claude Sessions: limit reset — starting auto resume sweep.");
    expect(typedInto).toHaveLength(1);
    rec.config.set("autoResumeAfterReset", false);
    fireConfigurationChange("claudeSessionMonitor.autoResumeAfterReset");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(typedInto).toHaveLength(1);
    expect(ui.infos).toContain("Claude Sessions: resume stopped: autoResumeAfterReset is off.");
  });

  it("turning wakeDeadTabs on starts the tab waker without a restart", () => {
    const start = vi.spyOn(TabWaker.prototype, "start");
    const reads: string[] = [];
    const ctx = mkCtx();
    ctx.workspaceState = {
      get: (key: string) => {
        reads.push(key);
        return undefined;
      },
      update: () => Promise.resolve(),
    };
    lastCtx = ctx;
    ext.activate(ctx);
    expect(reads).not.toContain("csm.wake.registry"); // off: the waker reads nothing
    rec.config.set("wakeDeadTabs", true);
    fireConfigurationChange("claudeSessionMonitor.wakeDeadTabs");
    expect(start).toHaveBeenCalledTimes(2);
    expect(reads).toContain("csm.wake.registry");
    start.mockRestore();
  });

  it("a Claude Code without the commands the automations call keeps the typing sweep off with one notice in the Sessions view, until an update brings them back", async () => {
    vi.useFakeTimers();
    rec.claudeCommands = [];
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const posted: any[] = [];
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.view")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: () => ({ dispose() {} }), postMessage: (m: any) => { posted.push(m); } }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: ["notes.md", NOTES_TAB] }]);
    const ui = recordMessages();
    const typedInto = recordTyping(e);
    rec.commands.get("claudeSessionMonitor.resumeAll")!();
    await vi.advanceTimersByTimeAsync(10_000);
    const reason = "Claude Code 2.1.327 has no claude-vscode.editor.open or claude-vscode.focus command";
    expect(typedInto).toEqual([]);
    expect(e.calls).toEqual([]);
    expect(ui.infos).toContain(`Claude Sessions: resume is off: ${reason}.`);
    const claude = (p: any) => p.health.filter((x: any) => x.provider === "claude");
    expect(claude(posted[posted.length - 1])).toEqual([expect.objectContaining({ state: "degraded", message: `tab automation off: ${reason}` })]);

    rec.claudeCommands = ["claude-vscode.editor.open", "claude-vscode.focus"]; // Claude Code updated
    for (const listener of rec.extensionListeners) listener();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(claude(posted[posted.length - 1])).toEqual([expect.objectContaining({ state: "ready" })]);
  });

  it("a remote send types into the session's tab only with at least 10 s of the command's time left", async () => {
    vi.useFakeTimers();
    seedSession("notes", NOTES);
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await vi.advanceTimersByTimeAsync(2_000);
    const e = fakeEditor([{ viewColumn: 1, labels: [NOTES_TAB, "notes.md"] }], [NOTES_TAB]);
    const typedInto = recordTyping(e);
    rec.globals.set("remote.typeFallback", true);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); // keystrokes need macOS
    restorers.push(() => Object.defineProperty(process, "platform", platform));
    const send = async (id: string, left: number) => {
      const out = rec.bridgeDeps.execute({ id, type: "send", sessionId: "notes", text: "run the tests" }, new AbortController().signal, Date.now() + left);
      await vi.advanceTimersByTimeAsync(5_000);
      return out;
    };
    expect(await send("s1", 9_000)).toEqual({ ok: false, message: "not delivered via typed: timed out" });
    expect(typedInto).toEqual([]);
    expect(await send("s2", 60_000)).toEqual({ ok: true, message: "delivered via typed" });
    expect(typedInto).toEqual([NOTES_TAB]);
  });
});

describe("closingStatusMarkers setting", () => {
  // A your-turn Claude session whose final reply ends in an ordinary "✅ ..." line.
  function seedYourTurn(): void {
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const dir = `${HOME}/.claude/projects/-repo`;
    const mon = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(mon, { recursive: true });
    const tx = `${dir}/s-closing.jsonl`;
    const lines = [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "run the tests" }] }, timestamp: iso(now - 40) },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Ran the suite.\n\n✅ All tests pass" }], stop_reason: "end_turn" }, timestamp: iso(now - 30) },
    ];
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(`${mon}/s-closing.json`, JSON.stringify({ session_id: "s-closing", provider: "claude", state: "idle", ts: now - 35, cwd: "/repo", transcript_path: tx }));
  }
  async function yourTurnRow(): Promise<any> {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const posted: any[] = [];
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.view")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: () => ({ dispose() {} }), postMessage: (m: any) => { posted.push(m); } }),
    );
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate(), posts the rows
    const done = posted[posted.length - 1].groups.find((g: { key: string }) => g.key === "done");
    return done?.rows.find((r: { id: string }) => r.id === "claude:s-closing");
  }

  it("off by default: the your-turn row keeps the plain dot, with no closing text in the row or its tooltip", async () => {
    seedYourTurn();
    const row = await yourTurnRow();
    expect(row).toBeDefined();
    expect(row.closing).toBe("");
    expect(row.closingText).toBe("");
    expect(row.tip).not.toContain("closing:");
  });

  it("on: the your-turn row carries the closing marker and its text, and the tooltip a closing line", async () => {
    rec.config.set("closingStatusMarkers", true);
    seedYourTurn();
    const row = await yourTurnRow();
    expect(row.closing).toBe("done");
    expect(row.closingText).toBe("All tests pass");
    expect(row.tip).toContain("closing: ✅ All tests pass");
  });

  // A ⏳ session whose final reply was written `agoSec` ago and names `dueSec` (epoch) as its finish time.
  function seedPending(id: string, agoSec: number, dueSec: number): string {
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const d = new Date(dueSec * 1000);
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const dir = `${HOME}/.claude/projects/-repo`;
    const mon = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(mon, { recursive: true });
    const tx = `${dir}/${id}.jsonl`;
    const lines = [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "ship it" }] }, timestamp: iso(now - agoSec - 10) },
      { type: "assistant", message: { id: `m-${id}`, content: [{ type: "text", text: `Pushed.\n\n⏳ Kapatma: CI ve deploy · bitiş ~${hhmm}` }], stop_reason: "end_turn" }, timestamp: iso(now - agoSec) },
    ];
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(`${mon}/${id}.json`, JSON.stringify({ session_id: id, provider: "claude", state: "idle", ts: now - agoSec + 1, cwd: "/repo", transcript_path: tx }));
    return hhmm;
  }
  async function sessionsPayload(): Promise<any> {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const posted: any[] = [];
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.view")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: () => ({ dispose() {} }), postMessage: (m: any) => { posted.push(m); } }),
    );
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate(), posts the rows
    return posted[posted.length - 1];
  }

  it("on: an on-time ⏳ row moves to In background, right after Your turn, soonest finish first", async () => {
    rec.config.set("closingStatusMarkers", true);
    seedYourTurn();
    const now = Date.now() / 1000;
    const later = seedPending("s-later", 30, now + 7200);
    const sooner = seedPending("s-sooner", 30, now + 3600);
    const p = await sessionsPayload();
    const keys = p.groups.map((g: { key: string }) => g.key);
    expect(keys.indexOf("background")).toBe(keys.indexOf("done") + 1);
    const done = p.groups.find((g: { key: string }) => g.key === "done");
    const bg = p.groups.find((g: { key: string }) => g.key === "background");
    expect(done.count).toBe(1);
    expect(bg.label).toBe("In background");
    expect(bg.count).toBe(2);
    expect(bg.rows.map((r: { id: string }) => r.id)).toEqual(["claude:s-sooner", "claude:s-later"]);
    expect(bg.rows.map((r: { due: string }) => r.due)).toEqual([sooner, later]);
    expect(bg.rows[0]).toMatchObject({ closing: "pending", late: "" });
    const bar = rec.statusBars.find((s) => String(s.tooltip).includes("your turn:"));
    expect(bar.tooltip).toContain("your turn: 1\nin background: 2");
  });

  it("on: an overdue ⏳ row goes back to Your turn with the late warning", async () => {
    rec.config.set("closingStatusMarkers", true);
    const now = Date.now() / 1000;
    const due = seedPending("s-late", 7200, now - 3600);
    const p = await sessionsPayload();
    expect(p.groups.find((g: { key: string }) => g.key === "background")).toBeUndefined();
    const row = p.groups.find((g: { key: string }) => g.key === "done").rows.find((r: { id: string }) => r.id === "claude:s-late");
    expect(row).toMatchObject({ closing: "pending", due, late: `past its finish time (~${due}); may be stuck` });
    expect(row.tip).toContain(`past its finish time (~${due}); may be stuck`);
  });

  it("off: a ⏳ session stays a plain Your turn row with no In background group", async () => {
    seedPending("s-off", 30, Date.now() / 1000 + 3600);
    const p = await sessionsPayload();
    expect(p.groups.map((g: { key: string }) => g.key)).toEqual(["done"]);
    const row = p.groups[0].rows.find((r: { id: string }) => r.id === "claude:s-off");
    expect(row).toMatchObject({ closing: "", closingText: "", due: "", late: "" });
    expect(row.tip).not.toContain("finish:");
  });

  // continuity's status.json with `ts` set `ageSec` ago and the given watch entries.
  function writeWatch(watch: Record<string, unknown>, ageSec = 5): void {
    const dir = `${HOME}/.claude/state/continuity`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/status.json`, JSON.stringify({ ts: Date.now() / 1000 - ageSec, watch }));
  }
  const rowOf = (p: any, id: string) => p.groups.flatMap((g: any) => g.rows).find((r: { id: string }) => r.id === `claude:${id}`);

  it("continuity channel on: late ⏳ rows the daemon follows read watched, gave up stays late, handed over is not late", async () => {
    rec.config.set("closingStatusMarkers", true);
    rec.config.set("continuityChannel", true);
    const now = Date.now() / 1000;
    const due = seedPending("s-watched", 7200, now - 3600);
    for (const id of ["s-plain", "s-gaveup", "s-skipped"]) seedPending(id, 7200, now - 3600);
    const next = now + 600;
    writeWatch({
      "s-watched": { state: "nudged", reason: "promise lapsed", next, sends: 1 },
      "s-gaveup": { state: "gave_up", reason: "no reply", next: null, sends: 3 },
      "s-skipped": { state: "skipped", reason: "relayed", next: null, sends: 0 },
    });
    const p = await sessionsPayload();
    const late = `past its finish time (~${due}); may be stuck`;
    expect(rowOf(p, "s-watched")).toMatchObject({ closing: "pending", due, late: "", watch: `watched · next ${fmtClock(next * 1000)}` });
    expect(p.groups.find((g: { key: string }) => g.key === "background").rows.map((r: { id: string }) => r.id)).toEqual(["claude:s-watched"]); // the others need you
    expect(rowOf(p, "s-gaveup")).toMatchObject({ late, watch: "gave up" });
    expect(rowOf(p, "s-skipped")).toMatchObject({ late: "", watch: "" });
    expect(rowOf(p, "s-plain")).toMatchObject({ late, watch: "" });
  });

  it("continuity watch: a stale file, or the channel off, leaves late rows as they are", async () => {
    rec.config.set("closingStatusMarkers", true);
    const now = Date.now() / 1000;
    const due = seedPending("s-watched", 7200, now - 3600);
    const late = `past its finish time (~${due}); may be stuck`;
    writeWatch({ "s-watched": { state: "planned", reason: "", next: null, sends: 0 } });
    expect(rowOf(await sessionsPayload(), "s-watched")).toMatchObject({ late, watch: "" }); // channel off
    disposeCtx(lastCtx);
    rec.config.set("continuityChannel", true);
    writeWatch({ "s-watched": { state: "planned", reason: "", next: null, sends: 0 } }, 600);
    expect(rowOf(await sessionsPayload(), "s-watched")).toMatchObject({ late, watch: "" }); // stale
  });

  it("continuity watch: a fresh entry without a next step reads just watched", async () => {
    rec.config.set("closingStatusMarkers", true);
    rec.config.set("continuityChannel", true);
    seedPending("s-watched", 7200, Date.now() / 1000 - 3600);
    writeWatch({ "s-watched": { state: "planned", reason: "", next: null, sends: 0 } });
    expect(rowOf(await sessionsPayload(), "s-watched")).toMatchObject({ late: "", watch: "watched" });
  });

  describe("notifyOnClosed", () => {
    let restorePlatform: () => void = () => {};
    beforeEach(() => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); // native notifications are macOS only
      restorePlatform = () => Object.defineProperty(process, "platform", platform);
    });
    afterEach(() => restorePlatform());

    const notes = (): string[] => rec.execFiles.filter((a) => a[0] === "osascript").map((a) => String(a[1]?.[1] ?? ""));
    // Ends a further turn of session `id` with `closing` (its final line).
    function finishTurn(id: string, closing: string): void {
      const now = Date.now() / 1000;
      const iso = (s: number) => new Date(s * 1000).toISOString();
      const tx = `${HOME}/.claude/projects/-repo/${id}.jsonl`;
      const lines = [
        { type: "user", message: { content: [{ type: "text", text: "go on" }] }, timestamp: iso(now - 3) },
        { type: "assistant", message: { id: `m2-${id}`, content: [{ type: "text", text: `Deployed.\n\n${closing}` }], stop_reason: "end_turn" }, timestamp: iso(now - 2) },
      ];
      fs.appendFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      fs.writeFileSync(`${HOME}/.claude/session-monitor/${id}.json`, JSON.stringify({ session_id: id, provider: "claude", state: "idle", ts: now - 1, cwd: "/repo", transcript_path: tx }));
    }

    it("one notification when an observed ⏳ session ends with ✅ or 🟡, none again for the same line", async () => {
      rec.config.set("closingStatusMarkers", true);
      rec.config.set("notifyOnClosed", true);
      const now = Date.now() / 1000;
      seedPending("s-done", 30, now + 3600);
      seedPending("s-blocked", 30, now + 3600);
      await sessionsPayload();
      expect(notes()).toEqual([]);
      finishTurn("s-done", "✅ Bu sohbetteki işler tamamlandı, kapatabilirsin.");
      finishTurn("s-blocked", "🟡 Senden bekliyor: deploy onayı");
      await rec.commands.get("claudeSessionMonitor.refresh")!();
      await rec.commands.get("claudeSessionMonitor.refresh")!();
      const sent = notes();
      expect(sent).toHaveLength(2);
      expect(sent).toContain('display notification "Bu sohbetteki işler tamamlandı, kapatabilirsin." with title "✅ session s-done: finished" sound name "Glass"');
      expect(sent).toContain('display notification "Senden bekliyor: deploy onayı" with title "🟡 session s-blocke: waits for you" sound name "Glass"');
    });

    it("nothing on startup for rows already closed, and nothing while the setting is off", async () => {
      rec.config.set("closingStatusMarkers", true);
      const now = Date.now() / 1000;
      seedPending("s-old", 30, now + 3600);
      finishTurn("s-old", "✅ Bu sohbetteki işler tamamlandı, kapatabilirsin.");
      rec.config.set("notifyOnClosed", true);
      await sessionsPayload(); // first seen already ✅: history, no notification
      seedPending("s-off", 30, now + 3600);
      rec.config.set("notifyOnClosed", false);
      await rec.commands.get("claudeSessionMonitor.refresh")!();
      finishTurn("s-off", "✅ Bu sohbetteki işler tamamlandı, kapatabilirsin.");
      await rec.commands.get("claudeSessionMonitor.refresh")!();
      expect(notes()).toEqual([]);
    });
  });
});

describe("resume terminals: reuse, and remote resume / send / kill without a hook pid", () => {
  const SID = "resumed-session";
  const TITLE = "fix the flaky test";
  let psCommand = "";

  // A your-turn terminal session whose hook record has no pid, plus a `claude`
  // that `which` resolves, so a remote resume may open a terminal.
  function activateWithSession(): (cmd: any) => Promise<{ ok: boolean; message: string }> {
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const dir = `${HOME}/.claude/projects/-repo`;
    const mon = `${HOME}/.claude/session-monitor`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(mon, { recursive: true });
    fs.mkdirSync(`${HOME}/bin`, { recursive: true });
    fs.writeFileSync(`${HOME}/bin/claude`, "#!/bin/sh\n", { mode: 0o755 });
    const tx = `${dir}/${SID}.jsonl`;
    const lines = [
      { type: "ai-title", aiTitle: TITLE },
      { type: "user", entrypoint: "cli", cwd: "/repo", message: { content: [{ type: "text", text: TITLE }] }, timestamp: iso(now - 40) },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Fixed." }], stop_reason: "end_turn" }, timestamp: iso(now - 30) },
    ];
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(`${mon}/${SID}.json`, JSON.stringify({ session_id: SID, provider: "claude", state: "idle", ts: now - 35, cwd: "/repo", transcript_path: tx }));
    rec.execFileImpl = (args) => {
      const cb = args[args.length - 1];
      if (args[0] === "which") cb(null, `${HOME}/bin/claude\n`, "");
      else if (args[0] === "ps" && args[1]?.[0] === "-p") cb(null, `${psCommand}\n`, "");
      else return false;
      return true;
    };
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const ready = rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate(), lists the session
    return async (cmd) => {
      await ready;
      return rec.bridgeDeps.execute(cmd, new AbortController().signal, Date.now() + 60_000);
    };
  }
  const refresh = () => rec.commands.get("claudeSessionMonitor.refresh")!();

  it("Resume in Terminal reuses and shows the live terminal it opened; a closed or exited one is replaced", () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const resume = rec.commands.get("claudeSessionMonitor.resumeSession")!;
    const view = { key: "claude:reuse", provider: "claude", sessionId: "reuse", title: "Reuse me", cwd: "/tmp" };
    resume(view);
    rec.terminals[0].shown = false;
    resume(view);
    expect(rec.terminals).toHaveLength(1);
    expect(rec.terminals[0].shown).toBe(true);

    for (const listener of rec.closeListeners) listener(rec.terminals[0]);
    resume(view);
    expect(rec.terminals).toHaveLength(2);

    rec.terminals[1].exitStatus = { code: 0, reason: 0 };
    resume(view);
    expect(rec.terminals).toHaveLength(3);
  });

  it("a second remote resume writes into the terminal the first one opened; once it exits a new one opens", async () => {
    const execute = activateWithSession();
    expect(await execute({ id: "r1", type: "resume", sessionId: SID })).toEqual({
      ok: true,
      message: `resume terminal opened in the background for "${TITLE}"`,
    });
    expect(rec.terminals).toHaveLength(1);
    expect(rec.terminals[0]).toMatchObject({ shown: false, options: { shellPath: `${HOME}/bin/claude`, shellArgs: ["--resume", SID] } });

    expect(await execute({ id: "r2", type: "resume", sessionId: SID })).toEqual({
      ok: true,
      message: `"resume" written into the open session "${TITLE}"`,
    });
    expect(rec.terminals).toHaveLength(1);
    expect(rec.terminals[0].sent).toEqual(["resume\r"]);

    rec.terminals[0].exitStatus = { code: 0, reason: 0 };
    await refresh();
    expect((await execute({ id: "r3", type: "resume", sessionId: SID })).message).toBe(
      `resume terminal opened in the background for "${TITLE}"`,
    );
    expect(rec.terminals).toHaveLength(2);
  });

  it("remote send reaches the resume terminal of a session without a hook pid; a ! line is rejected there", async () => {
    const execute = activateWithSession();
    await execute({ id: "r1", type: "resume", sessionId: SID });
    expect(await execute({ id: "s1", type: "send", sessionId: SID, text: "run the tests" })).toEqual({
      ok: true,
      message: "delivered via terminal",
    });
    expect(await execute({ id: "s2", type: "send", sessionId: SID, text: "!ls ~" })).toEqual({
      ok: false,
      message: "not delivered via terminal: rejected input",
    });
    expect(rec.terminals[0].sent).toEqual(["run the tests\r"]);
  });

  it("remote kill without a hook pid signals the resume terminal's process only when ps shows claude --resume <id>", async () => {
    const execute = activateWithSession();
    expect(await execute({ id: "k0", type: "kill", sessionId: SID })).toEqual({
      ok: false,
      message: "no process id known for this session",
    });
    await execute({ id: "r1", type: "resume", sessionId: SID });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      psCommand = `${HOME}/bin/claude --resume another-session`;
      expect(await execute({ id: "k1", type: "kill", sessionId: SID })).toEqual({
        ok: false,
        message: "the recorded process has exited or no longer matches",
      });
      expect(kill).not.toHaveBeenCalledWith(990001, "SIGTERM");

      psCommand = `${HOME}/bin/claude --resume ${SID}`;
      expect(await execute({ id: "k2", type: "kill", sessionId: SID })).toEqual({ ok: true, message: "sent SIGTERM to pid 990001" });
      expect(kill).toHaveBeenCalledWith(990001, "SIGTERM");
    } finally {
      kill.mockRestore();
    }
  });
});

describe("observer mode in an Extension Development Host", () => {
  const UA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const UB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const MON = `${HOME}/.claude/session-monitor`;
  const OLD_STATUS = `${MON}/old-session.json`;
  const MODE = { Production: 1, Development: 2, Test: 3 };
  const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const card = (payload: any, id: string) => payload.providers.find((p: any) => p.accountId === id);
  const writesUnderHome = () => watchRec.writes.filter((w) => w.includes(HOME));
  const observerLog = () => rec.outputChannels.flatMap((c) => c.lines).join("\n");
  const debugLog = () => (fs.existsSync(`${MON}/csm-debug.log`) ? fs.readFileSync(`${MON}/csm-debug.log`, "utf8") : "");

  // What a normal window acts on: a registry still on A while ~/.claude.json names B (the registry
  // follows), A's live usage at 99% near its reset (auto-resume), B's stored live token with
  // claude-switch installed (its vault gets seeded once the profile names B), a status file 13 h old (cleanup), a transcript
  // (the token-count cache), and the wake, continuity and auto-resume settings on. Returns the secrets.
  function seedSharedState(): Record<string, string> {
    const now = Date.now();
    const s5 = [{ key: "session", label: "Session (5h)", pct: 99, resetMs: now + 600_000 }];
    fs.mkdirSync(MON, { recursive: true });
    const accounts = [{ id: UA, email: "a@x.com", lastSeenTs: 100 }, { id: UB, email: "b@x.com", lastSeenTs: 50 }];
    fs.writeFileSync(`${MON}/accounts.json`, JSON.stringify({ v: 1, activeId: UA, accounts }));
    fs.writeFileSync(`${MON}/official-usage.json`, JSON.stringify({ gauges: s5, ts: now / 1000 - 60, acct: UA }));
    for (const id of [UA, UB]) fs.writeFileSync(`${MON}/official-usage-${id.slice(0, 16)}.json`, JSON.stringify({ gauges: s5, ts: now / 1000 - 60 }));
    fs.writeFileSync(OLD_STATUS, JSON.stringify({ session_id: "old-session", provider: "claude", state: "idle", ts: now / 1000 - 13 * 3600 }));
    const old = new Date(now - 13 * 3600_000);
    fs.utimesSync(OLD_STATUS, old, old);
    fs.writeFileSync(`${HOME}/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: UB, emailAddress: "b@x.com" } }));
    fs.mkdirSync(`${HOME}/.claude/bin`, { recursive: true });
    fs.writeFileSync(`${HOME}/.claude/bin/claude-switch`, "#!/bin/sh\n", { mode: 0o755 });
    fs.mkdirSync(`${HOME}/.claude/projects/-repo`, { recursive: true });
    const turn = { type: "assistant", message: { content: [{ type: "text", text: "a" }], usage: { input_tokens: 1000, output_tokens: 0 } }, timestamp: new Date(now - 600_000).toISOString() };
    fs.writeFileSync(`${HOME}/.claude/projects/-repo/observer-tx.jsonl`, JSON.stringify(turn) + "\n");
    stopAtLimit("limited"); // auto-resume is for a session the limit stopped
    for (const key of ["wakeDeadTabs", "continuityChannel", "autoResumeAfterReset"]) rec.config.set(key, true);
    return { [`csm.origin.${UB}`]: tokenFingerprint("rt-b")!, [`csm.oauth.${UB}`]: JSON.stringify({ accessToken: "at-b", refreshToken: "rt-b", expiresAt: now + 3_600_000 }) };
  }

  // Activates in `mode` with the limits view resolved; only what the extension writes from here on is recorded.
  function activateIn(mode: number, secrets: Record<string, string>): { posted: any[]; send: (m: any) => void } {
    const ctx = mkCtx();
    ctx.extensionMode = mode;
    ctx.workspaceState = { get: (_k: string, def?: unknown) => def, update: () => Promise.resolve() };
    ctx.secrets.get = (k: string) => Promise.resolve(secrets[k]);
    ctx.secrets.store = vi.fn(() => Promise.resolve());
    ctx.secrets.delete = vi.fn(() => Promise.resolve());
    lastCtx = ctx;
    watchRec.writes.length = 0;
    ext.activate(ctx);
    const posted: any[] = [];
    let onMessage: (m: any) => void = () => undefined;
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.limits")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: (fn: (m: any) => void) => { onMessage = fn; }, postMessage: (m: any) => { if (m?.type !== "burn" && m?.type !== "works") posted.push(m); } }),
    );
    return { posted, send: (m) => onMessage(m) };
  }

  // A running window, in 1 s steps: the usage polls, the 30 s registry reload and the 60 s token scan all come due.
  async function runFor(seconds: number): Promise<void> {
    for (let i = 0; i < seconds; i++) {
      vi.advanceTimersByTime(1000);
      await settleAsync();
    }
  }

  it("Development mode starts no bridge, guard, wake, continuity or auto-resume, spawns nothing and writes nothing under the home, while both panels show the shared state", async () => {
    fakeClock();
    const secrets = seedSharedState();
    rec.config.set("restartGuard", true); // its own setting on: observer mode keeps it off all the same
    const { posted } = activateIn(MODE.Development, secrets);
    // ~/.claude.json is followed in memory only. Once a payload shows B active every later one must too,
    // across the 30 s registry reloads: the registry on disk still names A and this window never writes it.
    await vi.waitFor(() => expect(card(posted[posted.length - 1], UB).active).toBe(true), { timeout: 5000 });
    const followed = posted.length - 1;
    await runFor(65);
    expect([...new Set(posted.slice(followed).map((p) => card(p, UB).active))]).toEqual([true]);
    expect(rec.bridgeDeps).toBeNull();
    expect(rec.customEditors).toEqual([]);
    expect(rec.execFiles).toEqual([]);
    expect(rec.spawns).toEqual([]);
    expect(writesUnderHome()).toEqual([]);
    expect(fs.existsSync(OLD_STATUS)).toBe(true);
    expect(fs.existsSync(`${MON}/csm-debug.log`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(`${MON}/accounts.json`, "utf8")).activeId).toBe(UA);
    expect(rec.webviews.map((w) => w.id)).toEqual(expect.arrayContaining(["claudeSessionMonitor.view", "claudeSessionMonitor.limits"]));
    expect(card(posted[posted.length - 1], UB).gauges[0].pct).toBe(99); // B's usage as the other windows saved it
    expect(observerLog()).toContain(
      "observer mode (Extension Development Host): off remoteBridge, rotation, autoResume, wake, continuity, restartGuard, dailyReload, crashReload, usagePolls, accountWrites, sharedFiles",
    );
    expect(observerLog()).toContain("active: b@x.com (acct bbbbbbbb, from claude.json)");
    expect(observerLog()).not.toContain("auto-resume scheduled");
    expect(observerLog()).not.toContain("wake: activation");
  });

  it.each([
    ["Production", MODE.Production],
    ["Test", MODE.Test],
  ])("%s mode keeps every feature: the same state starts the bridge and the guard, runs `which claude` and writes the shared files", async (_name, mode) => {
    fakeClock();
    const secrets = seedSharedState();
    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementation(async (url: string) => {
      if (url !== "https://api.anthropic.com/api/oauth/profile") throw new Error("mocked");
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ account: { uuid: UB } }) }; // the seed asks whose login it is
    });
    try {
      activateIn(mode, secrets);
      await runFor(65);
      expect(rec.bridgeDeps).not.toBeNull();
      expect(rec.customEditors).toEqual(["claudeSessionMonitor.restartGuard"]);
      expect(rec.execFiles.map((args) => args[0])).toContain("which");
      expect(fs.existsSync(OLD_STATUS)).toBe(false); // the stale status file was cleaned up
      // Both finish on real file I/O, not on the fake clock: wait for them.
      await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(`${MON}/accounts.json`, "utf8")).activeId).toBe(UB), { timeout: 5000 }); // the registry followed ~/.claude.json
      await vi.waitFor(() => expect(fs.existsSync(`${HOME}/.claude/state/claude-switch/vault/${UB}.json`)).toBe(true), { timeout: 5000 }); // B's token seeded for claude-switch
      expect(fs.existsSync(`${MON}/token-buckets.json`)).toBe(true);
      expect(debugLog()).toContain("auto-resume scheduled");
      expect(debugLog()).toContain("wake: activation");
      expect(rec.outputChannels).toEqual([]);
    } finally {
      fetchMock.mockImplementation(() => Promise.reject(new Error("mocked")));
    }
  });

  it("dev.enableFeatures turns a listed feature back on in Development mode and leaves the others off", async () => {
    fakeClock();
    const secrets = seedSharedState();
    rec.config.set("dev.enableFeatures", ["remoteBridge"]);
    activateIn(MODE.Development, secrets);
    await runFor(5);
    expect(rec.bridgeDeps).not.toBeNull(); // the bridge started
    expect(rec.execFiles.map((args) => args[0])).toEqual(["which"]); // with its `which claude` lookup, and nothing else ran
    expect(rec.customEditors).toEqual([]);
    expect(writesUnderHome()).toEqual([]);
    expect(observerLog()).toContain("on through dev.enableFeatures remoteBridge");
  });

  it("Development mode refuses account and settings actions with a notice, and the commands of a feature that is off answer", async () => {
    fakeClock();
    const secrets = seedSharedState();
    const { posted, send } = activateIn(MODE.Development, secrets);
    await runFor(2);
    const registry = fs.readFileSync(`${MON}/accounts.json`, "utf8");
    await rec.commands.get("claudeSessionMonitor.forgetOtherAccounts")!();
    await rec.commands.get("claudeSessionMonitor.setEffortAll")!();
    await rec.commands.get("claudeSessionMonitor.refreshUsage")!(); // claude-switch is installed: no `tick --fresh` either
    send({ type: "useAccount", email: "a@x.com", at: Date.now() });
    for (const id of ["setRemoteToken", "remoteStatus", "openRestartGuard", "wakeDeadTabsNow"]) await rec.commands.get(`claudeSessionMonitor.${id}`)!();
    await runFor(2);
    const notices = (id: string) => rec.infoMessages.filter((m) => m.includes(`${id} is off in this Extension Development Host`)).length;
    expect([notices("accountWrites"), notices("remoteBridge"), notices("restartGuard"), notices("wake")]).toEqual([2, 2, 1, 1]);
    expect(posted[posted.length - 1].useResult).toMatchObject({ email: "a@x.com", ok: false });
    expect(posted[posted.length - 1].useResult.text).toContain("accountWrites is off");
    expect(lastCtx.secrets.store).not.toHaveBeenCalled();
    expect(lastCtx.secrets.delete).not.toHaveBeenCalled();
    expect(fs.readFileSync(`${MON}/accounts.json`, "utf8")).toBe(registry);
    expect(fs.existsSync(`${HOME}/.claude/settings.json`)).toBe(false);
    expect(rec.spawns).toEqual([]);
    expect(rec.execFiles).toEqual([]);
    expect(writesUnderHome()).toEqual([]);
  });
});

describe("the debug log: activation line, session summary, drop events and errors.json", () => {
  const MON = `${HOME}/.claude/session-monitor`;
  const logLines = (): any[] =>
    fs.existsSync(`${MON}/csm-debug.log`)
      ? fs.readFileSync(`${MON}/csm-debug.log`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("the activation writes one line with the version, the pid and the window key first, and every line carries them", async () => {
    const storage = `${HOME}/workspaceStorage/0123abcd`;
    lastCtx = { ...mkCtx(), storageUri: { fsPath: `${storage}/softween.claude-code-session-monitor` }, extension: { packageJSON: { version: "9.9.9" } } };
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate()
    const win = storageKey(storage);
    const out = logLines();
    const at = out.findIndex((l) => l.feature === "activation");
    expect(out.filter((l) => l.feature === "activation")).toEqual([
      { ts: expect.any(String), pid: process.pid, win, ver: "9.9.9", feature: "activation", lvl: "info", msg: `activated: version 9.9.9 pid ${process.pid} window ${win}` },
    ]);
    expect(out.length - at).toBeGreaterThan(1); // the activation logged more, after its first line
    for (const l of out) expect(Object.keys(l)).toEqual(["ts", "pid", "win", "ver", "feature", "lvl", "msg"]);
    for (const l of out.slice(at)) expect(l).toMatchObject({ pid: process.pid, win, ver: "9.9.9" });
  });

  it("a window without a folder is empty-<pid>", () => {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    expect(logLines().find((l) => l.feature === "activation")).toMatchObject({ win: `empty-${process.pid}`, ver: "0.0.0" });
  });

  it("logs the session count every 5 minutes instead of every 20 s", async () => {
    vi.useFakeTimers();
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh, started by activate()
    const summaries = (): number => logLines().filter((l) => l.msg.startsWith("sessions=")).length;
    expect(summaries()).toBe(1); // the first refresh
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(summaries()).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(summaries()).toBe(2);
  });

  it("one line when 5 or more live sessions are gone within 60 s", async () => {
    const now = Date.now() / 1000;
    const dir = `${HOME}/.claude/projects/-repo`;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(MON, { recursive: true });
    const sids = [0, 1, 2, 3, 4, 5].map((i) => `${String(i).repeat(8)}-0000-4000-8000-000000000000`);
    const record = (sid: string, state: string, ts: number): void =>
      fs.writeFileSync(`${MON}/${sid}.json`, JSON.stringify({ session_id: sid, provider: "claude", state, ts, cwd: "/repo", transcript_path: `${dir}/${sid}.jsonl`, pid: process.pid }));
    for (const sid of sids) {
      const line = { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "work" }] }, timestamp: new Date((now - 40) * 1000).toISOString() };
      fs.writeFileSync(`${dir}/${sid}.jsonl`, JSON.stringify(line) + "\n");
      record(sid, "working", now - 30);
    }
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const refresh = rec.commands.get("claudeSessionMonitor.refresh")!;
    await refresh(); // the first refresh, started by activate(), sees them live
    for (const sid of sids) record(sid, "ended", now);
    await refresh();
    await refresh();
    const events = logLines().filter((l) => l.msg.includes("live sessions gone within 60 s"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ feature: "sessions", lvl: "info" });
    expect(events[0].msg).toMatch(/^sessions: 6 live sessions gone within 60 s, 0 still live \(/);
    for (const sid of sids) expect(events[0].msg).toContain(sid.slice(0, 8));
  });

  it("errors.json gets the first stack and the count of a failing stage, saved after the first refresh and at dispose", async () => {
    vi.spyOn(ContinuityServer.prototype, "observe").mockImplementation(() => {
      throw new Error("continuity broke");
    });
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh; errors.json is saved after it
    const file = `${MON}/health/errors.json`;
    expect(JSON.parse(fs.readFileSync(file, "utf8")).errors["continuity: Error: continuity broke"].count).toBe(1);
    const refresh = rec.commands.get("claudeSessionMonitor.refresh")!;
    await refresh();
    await refresh();
    disposeCtx(lastCtx);
    lastCtx = undefined;
    const entry = JSON.parse(fs.readFileSync(file, "utf8")).errors["continuity: Error: continuity broke"];
    expect(entry).toMatchObject({ stage: "continuity", count: 3, ver: "0.0.0", win: `empty-${process.pid}` });
    expect(entry.stack).toMatch(/^Error: continuity broke\n\s+at /);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("the health file and the overseer heartbeat", () => {
  const MON = `${HOME}/.claude/session-monitor`;
  const STORAGE = `${HOME}/workspaceStorage/0123abcd`;
  const healthPath = (): string => `${MON}/health/${storageKey(STORAGE)}.json`;
  // A window with a folder, a version and a workspace state (without one the limits payload throws, as in mkCtx()).
  const ctxWithFolder = (): any => ({
    ...mkCtx(),
    storageUri: { fsPath: `${STORAGE}/softween.claude-code-session-monitor` },
    extension: { packageJSON: { version: "9.9.9" } },
    workspaceState: { get: (_k: string, def?: unknown) => def, update: () => Promise.resolve() },
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes this window's health file at activation and every 30 s, and removes it at dispose", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    lastCtx = ctxWithFolder();
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh; the first health write waits for it
    const first = JSON.parse(fs.readFileSync(healthPath(), "utf8"));
    expect(first).toEqual({
      v: 1,
      win: storageKey(STORAGE),
      pid: process.pid,
      version: "9.9.9",
      ts: Math.floor(Date.now() / 1000),
      features: { sessions: "ok", limits: "ok", codex: "disabled", burn: "ok", resets: "disabled", remote: "disabled", autoResume: "disabled", continuity: "disabled", wake: "disabled", restartGuard: "disabled", dailyReload: "disabled", notifications: "ok" },
      refreshP95Ms: expect.any(Number),
      refreshSamples: expect.any(Number),
      guardArmed: false,
    });
    expect(first.refreshSamples).toBeGreaterThanOrEqual(1); // the first refresh, timed
    expect(fs.statSync(healthPath()).mode & 0o777).toBe(0o600);
    await vi.advanceTimersByTimeAsync(30_000);
    const second = JSON.parse(fs.readFileSync(healthPath(), "utf8"));
    expect(second.ts).toBe(first.ts + 30);
    expect(second.refreshSamples).toBeGreaterThan(10); // every refresh in between was timed
    disposeCtx(lastCtx);
    lastCtx = undefined;
    expect(fs.existsSync(healthPath())).toBe(false);
  });

  it("a feature whose refresh stage throws is in error in the health file", async () => {
    vi.spyOn(ContinuityServer.prototype, "observe").mockImplementation(() => {
      throw new Error("continuity broke");
    });
    rec.config.set("continuityChannel", true);
    lastCtx = ctxWithFolder();
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh; the first health write waits for it
    expect(JSON.parse(fs.readFileSync(healthPath(), "utf8")).features).toMatchObject({ continuity: "error", sessions: "ok" });
  });

  it("a refresh that throws outside every stage guard puts sessions in error in the health file", async () => {
    rec.config.set("resourceSampleMs", { valueOf: () => { throw new Error("sampler setting broke"); } }); // read after every stage guard
    lastCtx = ctxWithFolder();
    ext.activate(lastCtx);
    await rec.commands.get("claudeSessionMonitor.refresh")!(); // the first refresh; the first health write waits for it
    expect(JSON.parse(fs.readFileSync(healthPath(), "utf8")).features).toMatchObject({ sessions: "error", limits: "ok" });
  });

  it("sends the overseer heartbeat for all live windows only where ~/.claude/bin/overseer exists", async () => {
    lastCtx = ctxWithFolder();
    ext.activate(lastCtx);
    await settleAsync();
    const overseerCalls = (): any[][] => rec.execFiles.filter((args) => String(args[0]).endsWith("/.claude/bin/overseer"));
    expect(overseerCalls()).toEqual([]);
    disposeCtx(lastCtx);

    fs.mkdirSync(`${HOME}/.claude/bin`, { recursive: true });
    fs.writeFileSync(`${HOME}/.claude/bin/overseer`, "#!/bin/sh\n", { mode: 0o755 });
    rec.execFileImpl = (args) => {
      if (!String(args[0]).endsWith("/.claude/bin/overseer")) return false;
      args[args.length - 1](null, "", "");
      return true;
    };
    lastCtx = ctxWithFolder();
    ext.activate(lastCtx);
    await settleAsync();
    const [heartbeat, action] = overseerCalls().map((args) => args[1]);
    expect(heartbeat.slice(0, 7)).toEqual(["emit", "--tool", "session-monitor", "--heartbeat", "--every", "5m", "--data"]);
    expect(heartbeat[heartbeat.length - 1]).toMatch(/^1 window on 9\.9\.9; features in error: none; restart guard armed in 0 of 1; refresh p95 \d+ ms$/);
    expect(JSON.parse(heartbeat[7]).windows).toEqual([expect.objectContaining({ win: storageKey(STORAGE), version: "9.9.9", failing: [] })]);
    expect(action.slice(0, 5)).toEqual(["emit", "--tool", "session-monitor", "--level", "info"]);
    expect(fs.existsSync(`${MON}/health/emit.lock`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(`${MON}/health/emit.json`, "utf8"))).toMatchObject({ ts: expect.any(Number) });
  });
});

describe("a window that closes during a refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops the refresh at its next await: no session collection and no shared-file write after it", async () => {
    const collect = vi.spyOn(SessionCollector.prototype, "collect");
    // A hook record older than 12 h: the refresh's monitor-dir cleanup, after the transcript scan, would delete it.
    const MON = `${HOME}/.claude/session-monitor`;
    const stale = `${MON}/e7ec778d-bd90-48a0-8fad-0dbd854ddb1e.json`;
    fs.mkdirSync(MON, { recursive: true });
    fs.writeFileSync(stale, JSON.stringify({ session_id: "e7ec778d-bd90-48a0-8fad-0dbd854ddb1e", state: "ended", ts: 0 }));
    const old = new Date(Date.now() - 13 * 3600 * 1000);
    fs.utimesSync(stale, old, old);
    lastCtx = mkCtx();
    ext.activate(lastCtx); // the first refresh starts and waits on its transcript scan
    disposeCtx(lastCtx);
    lastCtx = undefined;
    watchRec.writes.length = 0;
    await settleAsync(10);
    expect(collect).not.toHaveBeenCalled();
    expect(fs.existsSync(stale)).toBe(true);
    // The debug log is left out: activation's own async work may still append a line to it.
    expect(watchRec.writes.filter((w) => !w.endsWith("/csm-debug.log"))).toEqual([]);
  });
});

describe("sessions of a second Mac (macpair)", () => {
  const PEER = `${HOME}/.claude/state/macpair/peer.json`;
  const ROWS = `${HOME}/.claude/session-monitor/panel/rows.json`;
  function seedOwn(state = "idle", ago = 35): void {
    const now = Date.now() / 1000;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    fs.mkdirSync(`${HOME}/.claude/projects/-repo`, { recursive: true });
    fs.mkdirSync(`${HOME}/.claude/session-monitor`, { recursive: true });
    const tx = `${HOME}/.claude/projects/-repo/own.jsonl`;
    const lines = [
      { type: "custom-title", customTitle: "WEBSHOP s2 - checkout", sessionId: "own" },
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "go" }] }, timestamp: iso(now - 40) },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }, timestamp: iso(now - 30) },
    ];
    fs.writeFileSync(tx, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(`${HOME}/.claude/session-monitor/own.json`, JSON.stringify({ session_id: "own", provider: "claude", state, ts: now - ago, cwd: "/repo", transcript_path: tx }));
  }
  function seedPeer(): void {
    fs.mkdirSync(`${HOME}/.claude/state/macpair`, { recursive: true });
    const sessions = [{ sid: "far", name: "GARDEN s1 - watering", status: "busy", cwd: "/repo", intent: "" }];
    fs.writeFileSync(PEER, JSON.stringify({ v: 2, machine: "main", label: "desk", other_label: "rack", ts: Date.now() / 1000, sessions }));
  }
  async function open() {
    lastCtx = mkCtx();
    ext.activate(lastCtx);
    const posted: any[] = [];
    let send: (m: unknown) => void = () => undefined;
    rec.webviews.find((w) => w.id === "claudeSessionMonitor.view")!.p.resolveWebviewView(
      webviewView({ options: {}, html: "", onDidReceiveMessage: (fn: (m: unknown) => void) => { send = fn; return { dispose() {} }; }, postMessage: (m: any) => { posted.push(m); } }),
    );
    const refresh = () => rec.commands.get("claudeSessionMonitor.refresh")!();
    await refresh();
    return { last: () => posted[posted.length - 1], send, refresh };
  }
  const rowsOf = (p: any): any[] => p.groups.flatMap((g: any) => g.rows);

  it("lists both Macs' sessions with their computer and project, filters by computer, and hands its own rows over", async () => {
    rec.config.set("projects", [{ name: "webshop", patterns: ["webshop"] }]);
    seedOwn();
    seedPeer();
    const panel = await open();
    expect(rowsOf(panel.last()).map((r) => [r.who, r.machine, r.project]).sort()).toEqual([["GARDEN s1", "desk", "garden"], ["WEBSHOP s2", "rack", "webshop"]]);
    expect(panel.last().machines).toEqual({ names: ["rack", "desk"], counts: { rack: 1, desk: 1 }, filter: "all" });
    expect(panel.last().projects.names).toEqual(["webshop", "garden"]);
    expect(panel.last().providerCounts.all).toBe(2);

    panel.send({ type: "filterMachine", id: "desk" });
    await vi.waitFor(() => expect(rowsOf(panel.last()).map((r) => r.id)).toEqual(["claude:far"]));

    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(ROWS, "utf8")).rows.map((r: any) => r.key)).toEqual(["claude:own"]));
  });

  it("counts and filters each of three Macs", async () => {
    seedOwn();
    seedPeer();
    const desk = JSON.parse(fs.readFileSync(PEER, "utf8"));
    const far = (sid: string, name: string) => ({ sid, name, status: "busy", cwd: "/repo", intent: "" });
    fs.mkdirSync(`${HOME}/.claude/state/macpair/peers`, { recursive: true });
    fs.writeFileSync(`${HOME}/.claude/state/macpair/peers/main.json`, JSON.stringify(desk));
    fs.writeFileSync(`${HOME}/.claude/state/macpair/peers/m3.json`, JSON.stringify({ ...desk, machine: "m3", label: "m3", sessions: [far("x", "SHED s1 - roof"), far("y", "SHED s2 - door")] }));
    const panel = await open();
    expect(panel.last().machines).toEqual({ names: ["rack", "m3", "desk"], counts: { rack: 1, m3: 2, desk: 1 }, filter: "all" });
    panel.send({ type: "filterMachine", id: "m3" });
    await vi.waitFor(() => expect(rowsOf(panel.last()).map((r) => [r.id, r.machine]).sort()).toEqual([["claude:x", "m3"], ["claude:y", "m3"]]));
  });

  describe("a session whose process a window reload ended", () => {
    const HEALTH = `${HOME}/.claude/session-monitor/health`;
    const otherWindow = (pid: number) => {
      fs.mkdirSync(HEALTH, { recursive: true });
      const h = { v: 1, win: "00112233445566aa", pid, version: "9.9.9", ts: Date.now() / 1000, features: {}, refreshP95Ms: null, refreshSamples: 0, guardArmed: false, openTabs: ["own"] };
      fs.writeFileSync(`${HEALTH}/${h.win}.json`, JSON.stringify(h));
    };
    const written = () => vi.waitFor(() => JSON.parse(fs.readFileSync(ROWS, "utf8")).rows.map((r: any) => r.key));

    it("goes to the other Mac while another window has its tab, and stays out of this window's own list", async () => {
      seedOwn("ended", 20);
      seedPeer();
      otherWindow(process.pid);
      const panel = await open();
      expect(await written()).toEqual(["claude:own"]);
      expect(rowsOf(panel.last()).map((r) => r.id)).toEqual(["claude:far"]);
    });

    it("does not go there once that window is gone", async () => {
      seedOwn("ended", 20);
      seedPeer();
      otherWindow(2 ** 30); // no such process
      await open();
      expect(await written()).toEqual([]);
    });

    it("is named in this window's health file while this window has its tab", async () => {
      seedOwn("ended", 20);
      const groups = vscodeWindow.tabGroups as unknown as { all: unknown[] };
      const saved = groups.all;
      groups.all = [{ tabs: [{ label: "WEBSHOP s2 - checkout", input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") }] }];
      try {
        const panel = await open();
        expect(rowsOf(panel.last()).map((r) => r.id)).toEqual(["claude:own"]);
        expect(JSON.parse(fs.readFileSync(`${HEALTH}/empty-${process.pid}.json`, "utf8")).openTabs).toEqual(["own"]);
      } finally {
        groups.all = saved;
      }
    });

    it("is closed when the only tab with its name belongs to a running session of that name", async () => {
      seedOwn("ended", 20);
      const monitor = `${HOME}/.claude/session-monitor`;
      const own = JSON.parse(fs.readFileSync(`${monitor}/own.json`, "utf8"));
      const transcript = `${path.dirname(own.transcript_path)}/twin.jsonl`;
      fs.copyFileSync(own.transcript_path, transcript);
      fs.writeFileSync(`${monitor}/twin.json`, JSON.stringify({ ...own, session_id: "twin", state: "idle", event: "Stop", pid: process.pid, transcript_path: transcript }));
      const groups = vscodeWindow.tabGroups as unknown as { all: unknown[] };
      const saved = groups.all;
      const tab = () => ({ label: "WEBSHOP s2 - checkout", input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") });
      try {
        groups.all = [{ tabs: [tab()] }];
        const panel = await open();
        expect(rowsOf(panel.last()).map((r) => r.id)).toEqual(["claude:twin"]);
        groups.all = [{ tabs: [tab(), tab()] }];
        await panel.refresh();
        expect(rowsOf(panel.last()).map((r) => r.id).sort()).toEqual(["claude:own", "claude:twin"]);
      } finally {
        groups.all = saved;
      }
    });
  });

  it("the calm reload is wired up: a text tab left by it goes, a new one stands in front of a Claude Code tab, and shown tabs count", async () => {
    vi.useFakeTimers();
    const groups = vscodeWindow.tabGroups as any;
    const saved = { all: groups.all, close: groups.close, show: vscodeWindow.showTextDocument };
    const claude = { label: "Claude Code", isActive: true, input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") };
    const left = { label: "x", isActive: true, input: new (TabInputText as any)({ path: "/s/claude-tabs-return-shortly.txt" }) };
    const closed: unknown[] = [];
    const shown: unknown[] = [];
    try {
      groups.all = [{ viewColumn: 1, tabs: [claude], activeTab: claude }, { viewColumn: 2, tabs: [left], activeTab: left }];
      groups.close = async (tabs: unknown[]) => (closed.push(...tabs), true);
      (vscodeWindow as any).showTextDocument = async (_doc: unknown, opt: { viewColumn: number }) => void shown.push(opt.viewColumn);
      lastCtx = mkCtx();
      ext.activate(lastCtx);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(closed).toEqual([left]);
      await rec.reloadDeps.cover(true);
      expect(shown).toEqual([1]);
      rec.reloadDeps.uncover();
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toEqual([left, left]);
      expect((await rec.reloadDeps.tabMemory()).loaded).toBe(1);
    } finally {
      Object.assign(groups, { all: saved.all, close: saved.close });
      (vscodeWindow as any).showTextDocument = saved.show;
      vi.useRealTimers();
    }
  });

  it("names the account each session runs on: the recorded one, not the active login", async () => {
    seedOwn();
    const accounts = [{ id: "11111111-1111-4111-8111-111111111111", email: "ann@example.com", lastSeenTs: 2 }, { id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com", lastSeenTs: 1 }];
    fs.writeFileSync(`${HOME}/.claude/session-monitor/accounts.json`, JSON.stringify({ v: 1, activeId: accounts[0].id, accounts }));
    fs.mkdirSync(`${HOME}/.claude/state/owner-auth/home`, { recursive: true });
    fs.writeFileSync(`${HOME}/.claude/state/owner-auth/home/own.json`, JSON.stringify({ accountUuid: accounts[1].id, at: 1 }));
    const panel = await open();
    expect(panel.last().accounts).toBe(true);
    expect(rowsOf(panel.last()).map((r) => r.account)).toEqual(["bob"]);
    expect(rowsOf(panel.last())[0].tip).toContain("account: bob@example.com");
  });

  it("names the ChatGPT account of a Codex session next to the Claude ones", async () => {
    seedOwn();
    const claims = { email: "cat@example.com", "https://api.openai.com/auth": { chatgpt_user_id: "user-cat" } };
    const transcriptPath = `${HOME}/.codex/sessions/cx.jsonl`;
    fs.mkdirSync(`${HOME}/.codex/sessions`, { recursive: true });
    fs.writeFileSync(`${HOME}/.codex/auth.json`, JSON.stringify({ tokens: { id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` } }));
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: "session_meta", payload: { creator_user_id: "user-cat" } })}\n`);
    fs.writeFileSync(`${HOME}/.claude/session-monitor/accounts.json`, JSON.stringify({ v: 1, activeId: "a1", accounts: [{ id: "a1", email: "ann@example.com", lastSeenTs: 1 }] }));
    const now = Date.now() / 1000;
    const sessions = mapCodexThreads([{ id: "cx", createdAt: now, updatedAt: now, status: { type: "idle" }, path: transcriptPath, name: "Checkout" }], new Map(), { now, maxAgeSec: 3600, hideEndedOlderThanSec: 3600, showEnded: false });
    vi.spyOn(CodexAppServerClient.prototype, "refresh").mockResolvedValue({ sessions, usage: null, health: { provider: "codex", state: "ready" } });
    rec.config.set("enableCodex", true);
    const panel = await open();
    await vi.waitFor(() => expect(rowsOf(panel.last()).find((r) => r.id === "codex:cx")).toMatchObject({ account: "cat", tip: expect.stringContaining("account: cat@example.com") }));
    expect(panel.last().accounts).toBe(true); // one Claude and one Codex account are two
  });

  it("a click on the other Mac's row names that Mac and, without remote-tab, offers its window; nothing else acts on it", async () => {
    seedPeer();
    const info = vi.spyOn(vscodeWindow, "showInformationMessage").mockResolvedValue(undefined);
    const panel = await open();
    panel.send({ type: "open", id: "claude:far" });
    panel.send({ type: "kill", id: "claude:far" });
    await vi.waitFor(() => expect(info).toHaveBeenCalled());
    const shown = info.mock.calls.map((c) => c[0]);
    info.mockRestore();
    expect(shown).toEqual(['"GARDEN s1 - watering" runs on desk, in the VS Code window of that Mac.']);
  });

  it("closes a session of the other Mac with remote-tab, once however often it is clicked, and its row leaves the list", async () => {
    const sid = "11111111-1111-4111-8111-111111111111";
    seedPeer();
    fs.writeFileSync(PEER, fs.readFileSync(PEER, "utf8").replace('"far"', `"${sid}"`).replace('"busy"', '"idle"'));
    const panel = await open();
    const row = () => rowsOf(panel.last()).find((r) => r.id === `claude:${sid}`);
    expect(row()).toMatchObject({ machine: "desk", closeOn: "" }); // nothing could close it
    const tool = `${HOME}/.claude/bin/remote-tab`;
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.writeFileSync(tool, "");
    const calls: unknown[] = [];
    const answers: ((error: unknown, out: string, err: string) => void)[] = [];
    rec.execFileImpl = (args) => args[0] === tool && (calls.push(args[1]), answers.push(args.at(-1)), true);
    try {
      await panel.refresh();
      expect(row().closeOn).toBe("desk");
      panel.send({ type: "closeAway", id: `claude:${sid}` });
      panel.send({ type: "closeAway", id: `claude:${sid}` });
      expect(row()).toBeUndefined(); // at once, that Mac has not even been asked
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      await panel.refresh();
      expect(row()).toBeUndefined();
      answers.pop()!(Object.assign(new Error(), { code: 75 }), "", "remote-tab: desk is silent");
      await vi.waitFor(() => expect(row()).toBeDefined()); // it was not closed: the row is back
      panel.send({ type: "closeAway", id: `claude:${sid}` });
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      answers.pop()!(null, "", "");
      await panel.refresh();
      expect(row()).toBeUndefined();
      expect(calls).toEqual([["close", sid, "main"], ["close", sid, "main"]]);
    } finally {
      rec.execFileImpl = undefined;
      fs.rmSync(tool);
    }
  });

  it("without macpair the payload has no computers and no rows are written", async () => {
    seedOwn();
    const panel = await open();
    expect(panel.last().machines).toBeNull();
    expect(rowsOf(panel.last()).map((r) => r.machine)).toEqual([""]);
    expect(fs.existsSync(ROWS)).toBe(false);
  });
});
