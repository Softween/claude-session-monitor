import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

import {
  BUSY_STEP_MS,
  BUSY_WAIT_MS,
  COUNTDOWN_MS,
  CrashReloader,
  type CrashReloaderDeps,
  LOOP_GUARD_MS,
  NOT_NOW,
  RELOAD_NOW,
  SAME_CRASH_MS,
  SNOOZE_MS,
  crashpadDirs,
  isRendererCrash,
  type LocalFs,
  readDump,
  type ReportDisk,
  shownOnDisk,
} from "../src/crashReload";

const VERSION = "1.148.0";
const SIMULATED = 0x43507378;
const MAIN_PID = 22659;
const IPS = "Code Helper (Renderer)-2026-12-28-160224.ips";

/** A macOS crash report: a JSON header line, then the JSON report. */
const systemReport = (parentPid: number): Uint8Array => Buffer.from(`{"bug_type":"309"}\n${JSON.stringify({ pid: 87974, parentPid }, null, 2)}`);

/** A minidump laid out as Crashpad writes it: an exception stream and a Crashpad info stream with the annotations. */
function minidump(opts: { simple?: Record<string, string>; objects?: Record<string, string>; code?: number }): Uint8Array {
  const bytes: number[] = [];
  const alloc = (n: number): number => {
    const at = bytes.length;
    for (let i = 0; i < n; i++) bytes.push(0);
    return at;
  };
  const put = (at: number, n: number): void => {
    for (let i = 0; i < 4; i++) bytes[at + i] = (n >>> (8 * i)) & 0xff;
  };
  const blob = (s: string, nul: boolean): number => {
    const b = Buffer.from(s, "utf8");
    const at = alloc(4 + b.length + (nul ? 1 : 0));
    put(at, b.length);
    b.forEach((x, i) => (bytes[at + 4 + i] = x));
    return at;
  };
  put(alloc(32), 0x504d444d); // header: signature, version, stream count, directory rva
  put(8, 2);
  put(12, 32);
  const dir = alloc(24);
  const exc = alloc(48);
  put(exc + 8, opts.code ?? 6); // EXC_BREAKPOINT, as V8's OOM abort reports it
  const info = alloc(52);
  [6, 48, exc, 0x43500001, 52, info].forEach((n, i) => put(dir + i * 4, n));
  if (opts.simple) {
    const entries = Object.entries(opts.simple);
    const d = alloc(4 + entries.length * 8);
    put(d, entries.length);
    entries.forEach(([k, v], i) => {
      put(d + 4 + i * 8, blob(k, true));
      put(d + 8 + i * 8, blob(v, true));
    });
    put(info + 40, d);
  }
  if (opts.objects) {
    const list = alloc(16);
    const mod = alloc(28);
    put(list, 1);
    put(list + 12, mod);
    const entries = Object.entries(opts.objects);
    const objs = alloc(4 + entries.length * 12);
    put(objs, entries.length);
    entries.forEach(([k, v], i) => {
      put(objs + 4 + i * 12, blob(k, true));
      put(objs + 12 + i * 12, blob(v, false));
    });
    put(mod + 24, objs);
    put(info + 48, list);
  }
  return Uint8Array.from(bytes);
}

const RENDERER_OOM = minidump({ simple: { prod: "Electron" }, objects: { ptype: "renderer", _version: VERSION, "v8-oom-location": "CALL_AND_RETRY_LAST" } });

describe("readDump", () => {
  it("reads Chromium's crash keys from the module annotation objects", () => {
    expect(readDump(RENDERER_OOM)).toEqual({ ptype: "renderer", version: VERSION, oom: "CALL_AND_RETRY_LAST", simulated: false });
  });

  it("reads process-level simple annotations and marks a DumpWithoutCrashing report", () => {
    expect(readDump(minidump({ simple: { ptype: "renderer", _version: VERSION }, code: SIMULATED }))).toEqual({ ptype: "renderer", version: VERSION, oom: undefined, simulated: true });
  });

  it("returns undefined for a file that is no minidump or is cut short", () => {
    expect(readDump(Buffer.from("not a minidump at all, just text"))).toBeUndefined();
    expect(readDump(RENDERER_OOM.subarray(0, 120))).toBeUndefined();
    expect(readDump(new Uint8Array())).toBeUndefined();
  });
});

describe("isRendererCrash", () => {
  it("counts only a real crash of a renderer of this VS Code build", () => {
    const real = { ptype: "renderer", version: VERSION, simulated: false };
    expect(isRendererCrash(real, VERSION)).toBe(true);
    expect(isRendererCrash({ ...real, simulated: true }, VERSION)).toBe(false);
    expect(isRendererCrash({ ...real, ptype: "gpu-process" }, VERSION)).toBe(false);
    expect(isRendererCrash({ ...real, version: "1.147.0" }, VERSION)).toBe(false);
    expect(isRendererCrash({ simulated: false }, VERSION)).toBe(false); // a child process such as postgres
    expect(isRendererCrash(undefined, VERSION)).toBe(false);
  });
});

describe("crashpadDirs", () => {
  it("finds the Crashpad folders next to the User folder", () => {
    expect(crashpadDirs("/Lib/Code/User/globalStorage/softween.claude-code-session-monitor")).toEqual(["/Lib/Code/Crashpad/completed", "/Lib/Code/Crashpad/pending"]);
  });
});

const made: CrashReloader[] = [];
afterEach(() => made.splice(0).forEach((r) => r.dispose()));

/** A reloader over an in-memory Crashpad folder, a clock that sleeps advance, and recorded notifications and reloads. */
function harness(disk?: ReportDisk) {
  const h = { files: new Map<string, Uint8Array>(), logs: [] as string[], warned: [] as string[], reloads: 0, marked: 0, clock: 50_000_000, answer: undefined as string | undefined, tabs: 3, enabled: true, busyChecks: 0, busyFor: 0 };
  const deps: CrashReloaderDeps = {
    log: (m) => h.logs.push(m),
    busy: () => ++h.busyChecks <= h.busyFor,
    claudeTabs: () => h.tabs,
    dirs: async () => ["/cp/completed", "/cp/pending", "/reports"],
    mainPids: async () => [MAIN_PID],
    version: VERSION,
    enabled: () => h.enabled,
    now: () => h.clock,
    sleep: async (ms) => void (h.clock += ms),
    list: async (dir) => [...h.files.keys()].filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1)),
    read: async (file) => h.files.get(file) ?? new Uint8Array(),
    lastAutoReload: () => h.marked,
    markAutoReload: async (ms) => void (h.marked = ms),
    warn: async (_text, button) => (h.warned.push(button), h.answer),
    reload: async () => void h.reloads++,
    ...disk,
  };
  const reloader = new CrashReloader(deps);
  made.push(reloader);
  return { h, reloader };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("CrashReloader", () => {
  it("acts on none of the reports already there when the window starts", async () => {
    const { h, reloader } = harness();
    h.files.set("/cp/completed/old.dmp", RENDERER_OOM);
    await reloader.start();
    await reloader.tick();
    expect(h.logs[0]).toContain("crash reload: watching /cp/completed, /cp/pending, /reports (1 reports already there)");
    expect([h.warned, h.reloads]).toEqual([[], 0]);
  });

  it("reloads 20 s after a new renderer crash while Claude Code tabs are open", async () => {
    const { h, reloader } = harness();
    await reloader.start();
    const t0 = h.clock;
    h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
    await reloader.tick();
    expect(h.warned).toEqual([NOT_NOW]);
    expect(h.reloads).toBe(1);
    expect(h.clock - t0).toBe(COUNTDOWN_MS);
    expect(h.marked).toBe(h.clock);
    expect(h.logs).toContain("crash reload: renderer crash report new.dmp (V8 out of memory at CALL_AND_RETRY_LAST)");
    expect(h.logs.at(-1)).toBe("crash reload: reloading window (new.dmp, 3 Claude Code tabs)");
    await reloader.tick(); // the crash is mended: no second reload
    expect(h.reloads).toBe(1);
  });

  it("reloads for a macOS report when VS Code wrote no dump", async () => {
    const { h, reloader } = harness();
    await reloader.start();
    h.files.set(`/reports/${IPS}`, systemReport(MAIN_PID));
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW], 1]);
  });

  it("leaves macOS reports of another VS Code, of another process and cut short ones", async () => {
    const { h, reloader } = harness();
    await reloader.start();
    h.files.set(`/reports/${IPS}`, systemReport(MAIN_PID + 1));
    h.files.set("/reports/Code Helper (Plugin)-2026-12-28-160224.ips", systemReport(MAIN_PID));
    h.files.set("/reports/Code Helper (Renderer)-2026-12-28-160225.ips", systemReport(MAIN_PID).slice(0, 40));
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[], 0]);
  });

  it("takes the dump and the macOS report of one crash as one, and a later crash as new", async () => {
    const { h, reloader } = harness();
    h.marked = h.clock - 60_000; // asks, so nothing but the count of questions changes
    await reloader.start();
    h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
    await reloader.tick();
    h.clock += 8_000;
    h.files.set(`/reports/${IPS}`, systemReport(MAIN_PID));
    await reloader.tick();
    expect(h.warned).toEqual([RELOAD_NOW]);
    h.clock += SAME_CRASH_MS;
    h.files.set("/reports/Code Helper (Renderer)-2026-12-28-160400.ips", systemReport(MAIN_PID));
    await reloader.tick();
    expect(h.warned).toEqual([RELOAD_NOW, RELOAD_NOW]);
  });

  it("leaves the window for reports of anything but a renderer of this VS Code", async () => {
    const { h, reloader } = harness();
    await reloader.start();
    h.files.set("/cp/completed/postgres.dmp", minidump({}));
    h.files.set("/cp/completed/simulated.dmp", minidump({ objects: { ptype: "renderer", _version: VERSION }, code: SIMULATED }));
    h.files.set("/cp/pending/other-build.dmp", minidump({ objects: { ptype: "renderer", _version: "1.147.0" } }));
    h.files.set("/cp/pending/gpu.dmp", minidump({ objects: { ptype: "gpu-process", _version: VERSION } }));
    h.files.set("/cp/pending/garbage.dmp", Buffer.from("garbage"));
    h.files.set("/cp/completed/settings.dat", RENDERER_OOM);
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[], 0]);
  });

  it("leaves a window without Claude Code tabs, or with the setting off, and does not ask later", async () => {
    for (const setup of [(h: ReturnType<typeof harness>["h"]) => (h.tabs = 0), (h: ReturnType<typeof harness>["h"]) => (h.enabled = false)]) {
      const { h, reloader } = harness();
      setup(h);
      await reloader.start();
      h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
      await reloader.tick();
      await reloader.tick();
      expect([h.warned, h.reloads]).toEqual([[], 0]);
      expect(h.logs.at(-1)).toMatch(/^crash reload: (no Claude Code tab in this window|off \(claudeSessionMonitor\.crashReload\)), new\.dmp left as is$/);
    }
  });

  it("Not now: no reload, then asks again after 10 minutes", async () => {
    const { h, reloader } = harness();
    await reloader.start();
    h.answer = NOT_NOW;
    h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW], 0]);
    expect(h.logs.at(-1)).toBe("crash reload: not now, asking again in 10 min");
    expect(reloader.busy()).toBe(true); // still owed
    await reloader.tick();
    expect(h.warned).toHaveLength(1);
    h.clock += SNOOZE_MS;
    h.answer = undefined;
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW, NOT_NOW], 1]);
    expect(reloader.busy()).toBe(false);
  });

  it("waits while a tab automation runs, a minute at most", async () => {
    for (const [busyFor, waited] of [[2, 2 * BUSY_STEP_MS], [1e9, BUSY_WAIT_MS]] as const) {
      const { h, reloader } = harness();
      h.busyFor = busyFor;
      await reloader.start();
      const t0 = h.clock;
      h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
      await reloader.tick();
      expect(h.reloads).toBe(1);
      expect(h.clock - t0).toBe(COUNTDOWN_MS + waited);
    }
  });

  it("asks instead within 10 minutes of an automatic reload, and reloads only on the button", async () => {
    for (const answer of [undefined, RELOAD_NOW]) {
      const { h, reloader } = harness();
      h.marked = h.clock - 60_000;
      h.answer = answer;
      await reloader.start();
      h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
      await reloader.tick();
      await flush();
      expect(h.warned).toEqual([RELOAD_NOW]);
      expect(h.reloads).toBe(answer ? 1 : 0);
      expect(h.marked).toBe(h.clock - 60_000); // asking leaves the guard's clock as it was
    }
    const { h, reloader } = harness();
    h.marked = h.clock - LOOP_GUARD_MS;
    await reloader.start();
    h.files.set("/cp/completed/new.dmp", RENDERER_OOM);
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW], 1]);
  });
});

/** The Mac that shows a remote window: its files by path, a folder's mtime moving with each new file, and the calls made. */
function shownOn(files: Map<string, Uint8Array>, closed: string[] = []) {
  const calls: string[] = [];
  const inside = (dir: string): string[] => [...new Set([...files.keys()].filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1).split("/")[0] ?? ""))];
  const fs: LocalFs = {
    stat: async (p) => (calls.push(`stat ${p}`), { mtime: inside(p).length }),
    readDirectory: async (p) => {
      calls.push(`list ${p}`);
      const names = inside(p);
      if (names.length === 0 || closed.some((c) => p.startsWith(c))) throw new Error("NoPermissions or FileNotFound");
      return names.map((n) => [n, 1]);
    },
    readFile: async (p) => files.get(p) ?? Promise.reject(new Error("FileNotFound")),
  };
  return { fs, calls };
}

const CRASHPAD = "/Users/me/Library/Application Support/Code/Crashpad";
const REPORTS = "/Users/me/Library/Logs/DiagnosticReports";

describe("a remote window (shownOnDisk)", () => {
  it("reloads for a crash report on the computer that shows it", async () => {
    const files = new Map([[`${CRASHPAD}/completed/old.dmp`, RENDERER_OOM], [`${CRASHPAD}/pending/.keep`, new Uint8Array()]]);
    const { h, reloader } = harness(shownOnDisk(shownOn(files).fs, "Visual Studio Code"));
    await reloader.start();
    expect(h.logs[0]).toBe(`crash reload: watching ${CRASHPAD}/completed, ${CRASHPAD}/pending, ${REPORTS} (2 reports already there)`);
    await reloader.tick();
    expect(h.reloads).toBe(0);
    files.set(`${CRASHPAD}/completed/new.dmp`, RENDERER_OOM);
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW], 1]);
  });

  it("reloads for a macOS report of the VS Code that shows it", async () => {
    const lock = `${CRASHPAD.replace("Crashpad", "code.lock")}`;
    const files = new Map([[`${CRASHPAD}/completed/.keep`, new Uint8Array()], [`${REPORTS}/other.ips`, new Uint8Array()], [lock, Buffer.from(String(MAIN_PID))]]);
    const { h, reloader } = harness(shownOnDisk(shownOn(files).fs, "Visual Studio Code"));
    await reloader.start();
    files.set(`${REPORTS}/${IPS}`, systemReport(MAIN_PID));
    await reloader.tick();
    expect([h.warned, h.reloads]).toEqual([[NOT_NOW], 1]);
  });

  it("takes the home folder it may read, and the folder of this VS Code edition", async () => {
    const of = (user: string, app: string): string => `/Users/${user}/Library/Application Support/${app}/Crashpad`;
    const files = new Map([of("other", "Code"), of("me", "Code"), of("me", "Code - Insiders"), "/Users/Shared"].map((d) => [`${d}/completed/a.dmp`, RENDERER_OOM]));
    const { fs } = shownOn(files, ["/Users/other/"]);
    expect(await shownOnDisk(fs, "Visual Studio Code").dirs()).toEqual([`${CRASHPAD}/completed`, `${CRASHPAD}/pending`, REPORTS]);
    expect(await shownOnDisk(fs, "Visual Studio Code - Insiders").dirs()).toEqual([`${of("me", "Code - Insiders")}/completed`, `${of("me", "Code - Insiders")}/pending`, REPORTS]);
  });

  it("never looks in /Users/Shared, where every account may write", async () => {
    const files = new Map(["Shared", "me"].map((user) => [`/Users/${user}/Library/Application Support/Code/Crashpad/completed/a.dmp`, RENDERER_OOM]));
    const { fs, calls } = shownOn(files);
    expect(await shownOnDisk(fs, "Visual Studio Code").dirs()).toEqual([`${CRASHPAD}/completed`, `${CRASHPAD}/pending`, REPORTS]);
    expect(calls.filter((c) => c.includes("Shared"))).toEqual([]);
  });

  it("lists a folder again only once it changed", async () => {
    const files = new Map([[`${CRASHPAD}/completed/a.dmp`, RENDERER_OOM]]);
    const { fs, calls } = shownOn(files);
    const disk = shownOnDisk(fs, "Visual Studio Code");
    const lists = (): number => calls.filter((c) => c.startsWith("list")).length;
    expect(await disk.list(`${CRASHPAD}/completed`)).toEqual(["a.dmp"]);
    expect(await disk.list(`${CRASHPAD}/completed`)).toEqual(["a.dmp"]);
    expect(lists()).toBe(1);
    files.set(`${CRASHPAD}/completed/b.dmp`, RENDERER_OOM);
    expect(await disk.list(`${CRASHPAD}/completed`)).toEqual(["a.dmp", "b.dmp"]);
    expect(lists()).toBe(2);
  });

  it("says so and polls nothing when no report folder can be read", async () => {
    const { fs, calls } = shownOn(new Map());
    const { h, reloader } = harness(shownOnDisk(fs, "Visual Studio Code"));
    await reloader.start();
    expect(h.logs).toEqual(["crash reload: off, no folder with crash reports to read"]);
    calls.length = 0;
    await reloader.tick();
    expect([calls, h.reloads]).toEqual([[], 0]);
  });
});
