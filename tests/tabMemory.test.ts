import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ remoteName: undefined as string | undefined, files: new Map<string, string>() }));

/** VS Code's file system: `env.files` is the disk of the Mac with the screen, "file:" in a local window and "vscode-local:" in a remote one. */
vi.mock("vscode", () => {
  type U = { scheme: string; path: string };
  const at = (u: U): string => {
    if (u.scheme !== (env.remoteName ? "vscode-local" : "file")) throw new Error(`not the shown computer's disk: ${u.scheme}`);
    return u.path;
  };
  return {
    env: {
      appName: "Visual Studio Code",
      get remoteName() {
        return env.remoteName;
      },
    },
    Uri: { from: (u: U) => u },
    workspace: {
      fs: {
        readDirectory: async (u: U) => {
          const inside = [...env.files.keys()].filter((f) => f.startsWith(`${at(u)}/`));
          if (inside.length === 0) throw new Error("FileNotFound");
          return [...new Set(inside.map((f) => f.slice(at(u).length + 1).split("/")[0]))].map((n) => [n, 1]);
        },
        readFile: async (u: U) => new TextEncoder().encode(env.files.get(at(u)) ?? ""),
        writeFile: async (u: U, b: Uint8Array) => void env.files.set(at(u), new TextDecoder().decode(b)),
        delete: async (u: U) => void env.files.delete(at(u)),
      },
    },
  };
});

import { MEMORY_GAP_MS, NEAR_GAP_MS, NEAR_GB, STALE_MS, type WindowNote, goesFirst, parseNote, parseTabGb, readTabGb, tabMemoryProbe } from "../src/tabMemory";

const H = 3_600_000;

// `top -l 1 -o mem -stats pid,mem,command` and `pgrep -P 42548 -f -- --type=renderer` on the main Mac, 2026-12-25 15:27.
const TOP = `Processes: 751 total, 3 running, 748 sleeping, 5265 threads
2026/12/25 15:27:34
Load Avg: 10.51, 12.22, 9.67
CPU usage: 27.24% user, 35.19% sys, 37.56% idle
PhysMem: 23G used (4281M wired, 8239M compressor), 99M unused.

PID    MEM   COMMAND
35933  9262M Code Helper (Ren
42552  3641M Code Helper
172    2110M WindowServer
42562  791M  Code Helper (Ren
35794  593M  Code Helper (Plu
42548  559M  Code
42561  392M  Code Helper (Ren
`;
const RENDERERS = "35933\n42561\n42562\n71956\n71957\n";

describe("parseTabGb", () => {
  it("takes the largest renderer, not the gpu process or another app", () => {
    expect(parseTabGb(RENDERERS, TOP)).toBeCloseTo(9262 / 1024, 5);
    expect(parseTabGb("42561\n42562\n", TOP)).toBeCloseTo(791 / 1024, 5);
  });

  it("reads top's units and its change marks", () => {
    expect(parseTabGb("7\n", "7      12G   Code Helper (Ren\n")).toBe(12);
    expect(parseTabGb("7\n", "7      512M+ Code Helper (Ren\n")).toBe(0.5);
    expect(parseTabGb("7\n", "7      1024K Code Helper (Ren\n")).toBeCloseTo(1 / 1024, 8);
  });

  it.each([
    ["no renderer", "", TOP],
    ["pgrep failed", null, TOP],
    ["top failed", RENDERERS, null],
    ["a renderer top does not list", "99\n", TOP],
    ["an unknown format", "7\n", "7  9,2GB Code\n"],
    ["nothing used", "7\n", "7  0B Code\n"],
    ["more than one process can hold", "7\n", "7  900G Code\n"],
  ])("is unreadable with %s", (_name, renderers, top) => {
    expect(parseTabGb(renderers, top)).toBeUndefined();
  });
});

describe("readTabGb", () => {
  it.runIf(process.platform === "darwin")("asks for the renderers of this VS Code's main process", async () => {
    const calls: string[] = [];
    const run = async (cmd: string, args: string[] = []): Promise<string> => {
      calls.push([cmd, ...args].join(" "));
      return cmd === "pgrep" ? RENDERERS : TOP;
    };
    expect(await readTabGb(42548, run)).toBeCloseTo(9.04, 2);
    expect(calls).toEqual(["pgrep -P 42548 -f -- --type=renderer", "top -l 1 -o mem -stats pid,mem,command"]);
  });

  it.runIf(process.platform === "darwin")("waits for a top that a loaded computer slows down to 10 s", async () => {
    const run = async (cmd: string, _args: string[] = [], timeoutMs = 1000): Promise<string | null> =>
      cmd === "pgrep" ? RENDERERS : timeoutMs > 10_000 ? TOP : null;
    expect(await readTabGb(42548, run)).toBeCloseTo(9.04, 2);
  });
});

describe("parseNote", () => {
  const NOW = 1_800_000_000_000;
  const text = (over: object = {}): string => JSON.stringify({ ts: NOW - 60_000, upMs: 5 * H, loaded: 30, gb: 9.1, ...over });

  it("reads a note", () => {
    expect(parseNote("a", text(), NOW)).toEqual({ win: "a", ts: NOW - 60_000, upMs: 5 * H, loaded: 30, gb: 9.1 });
  });

  it("a stale one, or one from a clock far ahead, does not count", () => {
    expect(parseNote("a", text({ ts: NOW - STALE_MS - 1 }), NOW)).toBeUndefined();
    expect(parseNote("a", text({ ts: NOW + STALE_MS + 1 }), NOW)).toBeUndefined();
  });

  it.each([["", "empty"], ['{"ts":', "cut short"], ["null", "no object"], [`{"ts":${NOW}}`, "no counts"], [text({ loaded: "30" }), "a wrong type"]])("%j does not count (%s)", (t) => {
    expect(parseNote("a", t, NOW)).toBeUndefined();
  });

  it.each([[-1], [0], [900], ["9.1"], [null]])("an implausible %j GB is left out, the window's tabs still count", (gb) => {
    expect(parseNote("a", text({ gb }), NOW)).toEqual({ win: "a", ts: NOW - 60_000, upMs: 5 * H, loaded: 30, gb: undefined });
  });
});

describe("goesFirst", () => {
  const note = (win: string, loaded: number, upMs = 9 * H): WindowNote => ({ win, loaded, upMs, ts: 0 });

  it("the window with more loaded tabs", () => {
    expect(goesFirst(note("local", 22), [note("remote", 59)], 6)).toBe(false);
    expect(goesFirst(note("remote", 59), [note("local", 22)], 6)).toBe(true);
    expect(goesFirst(note("only", 1), [], 6)).toBe(true);
  });

  it("the lower key when both hold as many", () => {
    expect([goesFirst(note("a", 5), [note("b", 5)], 6), goesFirst(note("b", 5), [note("a", 5)], 6)]).toEqual([true, false]);
  });

  it("the other one once the first has reloaded, however many tabs are back in it", () => {
    expect(goesFirst(note("local", 22), [note("remote", 59, MEMORY_GAP_MS - 1)], NEAR_GB - 0.1)).toBe(true);
    expect(goesFirst(note("local", 22), [note("remote", 59, NEAR_GAP_MS - 1)], NEAR_GB)).toBe(true);
  });

  it("near the crash size a window counts again 1 h after its reload, so that not both go", () => {
    const [a, b] = [note("local", 22, 2 * H), note("remote", 59, 2 * H)];
    expect([goesFirst(a, [b], NEAR_GB), goesFirst(b, [a], NEAR_GB)]).toEqual([false, true]);
  });
});

describe("tabMemoryProbe", () => {
  const ID = "softween.claude-code-session-monitor";
  const NOTES = `/Users/me/Library/Application Support/Code/User/globalStorage/${ID}/tab-memory`;
  const ctx = (path: string) => ({ globalStorageUri: { path } }) as any;
  const local = (win: string, loaded: number | undefined, gb: number | undefined) => tabMemoryProbe(ctx(NOTES.replace("/tab-memory", "")), win, async () => loaded, async () => gb)();
  const remote = async (win: string, loaded: number) => {
    env.remoteName = "ssh-remote";
    const measured = vi.fn(async () => 99); // the remote computer's own VS Code
    try {
      const seen = await tabMemoryProbe(ctx(`/Users/you/.vscode-server/data/User/globalStorage/${ID}`), win, async () => loaded, measured)();
      expect(measured).not.toHaveBeenCalled();
      return seen;
    } finally {
      env.remoteName = undefined;
    }
  };

  beforeEach(() => {
    env.files.clear();
    vi.spyOn(process, "uptime").mockReturnValue(5 * 3600);
  });
  afterEach(() => vi.restoreAllMocks());

  it("a remote window takes the value a local one measured, and the window with more loaded tabs goes first in both", async () => {
    expect(await local("here", 22, 9.1)).toEqual({ gb: 9.1, loaded: 22, first: true });
    expect(await remote("far", 59)).toEqual({ gb: 9.1, loaded: 59, first: true });
    expect(await local("here", 22, 9.1)).toEqual({ gb: 9.1, loaded: 22, first: false });
    expect([...env.files.keys()].sort()).toEqual([`${NOTES}/far.json`, `${NOTES}/here.json`]);
  });

  it("while the first window reloads, its last note holds the others back until it writes a new one or is 3 minutes silent", async () => {
    const start = Date.now();
    const at = (min: number) => vi.spyOn(Date, "now").mockReturnValue(start + min * 60_000);
    const first = async () => (await local("here", 22, 9.1)).first;
    await local("here", 22, 9.1);
    await remote("far", 59); // its last check before the reload
    at(2);
    expect(await first()).toBe(false);
    at(3.1); // still not back
    expect(await first()).toBe(true);
    at(3.2); // back, one minute up, with every tab loaded again
    vi.spyOn(process, "uptime").mockReturnValue(60);
    await remote("far", 59);
    vi.spyOn(process, "uptime").mockReturnValue(5 * 3600);
    expect(await first()).toBe(true);
  });

  it("a remote window has no value without a local window's fresh one", async () => {
    expect(await remote("far", 59)).toEqual({ gb: undefined, loaded: 59, first: true });
    await local("here", 22, undefined);
    expect((await remote("far", 59)).gb).toBeUndefined();
    await local("here", 22, 9.1);
    const later = Date.now() + STALE_MS + 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await remote("far", 59)).gb).toBeUndefined();
  });

  it("of two local windows' values the newer counts", async () => {
    await local("a", 1, 9.1);
    const later = Date.now() + 30_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await local("b", 1, 4.2);
    expect((await remote("far", 59)).gb).toBe(4.2);
  });

  it("a window that cannot count its tabs holds no other one back", async () => {
    expect((await local("a", undefined, 9.1)).loaded).toBeUndefined();
    expect((await local("b", 1, 9.1)).first).toBe(true);
  });

  it("a remote window that finds the folder in two homes reads, writes and removes nothing", async () => {
    await local("here", 22, 9.1);
    env.files.set(`${NOTES.replace("/Users/me/", "/Users/other/")}/planted.json`, JSON.stringify({ ts: Date.now() - 25 * H, upMs: 5 * H, loaded: 1, gb: 20 }));
    const before = new Map(env.files);
    expect(await remote("far", 59)).toEqual({ gb: undefined, loaded: 59, first: true });
    expect(env.files).toEqual(before);
  });

  it("a storage folder that cannot be told fails the read, not the start of the reload", async () => {
    const probe = tabMemoryProbe({} as any, "a", async () => 1, async () => 9.1);
    await expect(probe()).rejects.toThrow();
  });

  it("removes a note a day old", async () => {
    env.files.set(`${NOTES}/gone.json`, JSON.stringify({ ts: Date.now() - 25 * H, upMs: H, loaded: 3 }));
    await local("a", 1, 9.1);
    expect([...env.files.keys()]).toEqual([`${NOTES}/a.json`]);
  });
});
