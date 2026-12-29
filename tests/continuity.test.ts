import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  ContinuityServer,
  continuityDir,
  focusBySlot,
  gateOf,
  heartbeat,
  pickTab,
  tabsFor,
  readText,
  restoreAfter,
  servable,
  servedFrom,
  storageDir,
  storageKey,
  windowKey,
  withServed,
  writeTextAtomic,
  type Gate,
  type ServerDeps,
  type Served,
  type TabRef,
} from "../src/continuity";
import type { LiveSession } from "../src/wakeTabs";
import { WindowIdle, type WindowUse } from "../src/windowIdle";
import type { Hold, WakeGate } from "../src/automationGate";

const NOW = Date.UTC(2026, 10, 18, 11, 25, 0); // a whole second
const NOW_S = NOW / 1000;
const STORAGE = "/Users/u/Library/Application Support/Code/User/workspaceStorage/4f9d0c7b1e2a3d5c6b7a8f9e0d1c2b3a";
const SID = "0b563428-5f1e-4c7a-9d2b-3e4f5a6b7c8d";
const SID2 = "1c674539-6a2f-4d8b-8e3c-4f5a6b7c8d9e";
const request = (id: string, sid = SID, title = "Fix the build", over: Record<string, unknown> = {}) => ({
  id,
  sid,
  storage: STORAGE,
  title,
  action: "open",
  ts: NOW_S - 10,
  expires: NOW_S + 900,
  ...over,
});
const file = (...requests: unknown[]) => ({ v: 1, ts: NOW_S - 10, requests });
const done = (sid: string, result: Served["result"], ts = NOW_S): Served => ({ sid, result, detail: "", ts });

/** An automation gate that lets every show through and counts them; abort() cancels the show in progress (automationGate.test.ts tests the real one). */
function openGate(over: Partial<WakeGate> = {}) {
  let ctl = new AbortController();
  const gate = {
    spent: 0,
    abort: (why: string): void => {
      ctl.abort(why);
      ctl = new AbortController();
    },
    hold: async (): Promise<Hold | undefined> => undefined,
    admit: async (): Promise<Hold | undefined> => undefined,
    spend: (): void => {
      gate.spent++;
    },
    beforeRestore: async (): Promise<Hold | undefined> => undefined,
    signal: (): AbortSignal => ctl.signal,
    ...over,
  };
  return gate;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("addressing", () => {
  it("storage is the workspace-storage directory; the heartbeat key is the first 16 hex of its sha256", () => {
    expect(storageDir(`${STORAGE}/softween.claude-code-session-monitor`)).toBe(STORAGE);
    expect(storageDir(undefined)).toBeUndefined();
    expect(storageKey(STORAGE)).toBe("c7464c24ed54e168"); // python3: hashlib.sha256(path.encode()).hexdigest()[:16]
    expect(storageKey(`${STORAGE}-2`)).not.toBe("c7464c24ed54e168");
    expect(windowKey(STORAGE, 4242)).toBe("c7464c24ed54e168"); // the key of the debug log and the health file too
    expect(windowKey(undefined, 4242)).toBe("empty-4242");
    expect(continuityDir("/home/u")).toBe("/home/u/.claude/state/continuity");
  });
});

describe("requests", () => {
  it("serves only the requests addressed to this window's storage directory, in the daemon's order", () => {
    const raw = file(request("r1"), request("r2", SID2, "Other", { storage: `${STORAGE}-2` }), request("r3", SID2, "Other"));
    expect(servable(raw, STORAGE, NOW, new Map())).toEqual([
      { id: "r1", sid: SID, title: "Fix the build" },
      { id: "r3", sid: SID2, title: "Other" },
    ]);
  });

  it("ignores expired requests (epoch seconds)", () => {
    const raw = file(request("past", SID, "t", { expires: NOW_S - 1 }), request("now", SID, "t", { expires: NOW_S }), request("next", SID, "t", { expires: NOW_S + 1 }));
    expect(servable(raw, STORAGE, NOW, new Map()).map((r) => r.id)).toEqual(["next"]);
  });

  it("ignores a sid that is not a UUID, another action, no title or id, an unknown version and a malformed file", () => {
    const bad = file(
      request("upper", SID.toUpperCase()),
      request("short", "0b563428"),
      request("path", `../${SID}`),
      request("close", SID, "t", { action: "close" }),
      request("untitled", SID, ""),
      request("noid", SID, "t", { id: "" }),
      request("noexpiry", SID, "t", { expires: "soon" }),
      null,
      "text",
    );
    expect(servable(bad, STORAGE, NOW, new Map())).toEqual([]);
    expect(servable({ ...file(request("r1")), v: 2 }, STORAGE, NOW, new Map())).toEqual([]);
    for (const raw of [undefined, null, "text", [], { v: 1 }, { v: 1, requests: {} }]) expect(servable(raw, STORAGE, NOW, new Map())).toEqual([]);
  });

  it("ignores an id already answered; one with no-process stays for its second try", () => {
    const served = new Map<string, Served>([
      ["a", done(SID, "opened")],
      ["b", done(SID, "no-tab")],
      ["c", done(SID, "failed")],
      ["d", done(SID, "no-process")],
    ]);
    const raw = file(...["a", "b", "c", "d", "e"].map((id) => request(id)));
    expect(servable(raw, STORAGE, NOW, served).map((r) => r.id)).toEqual(["d", "e"]);
  });
});

describe("gate", () => {
  it("shows while the window is unfocused or input idles 20 s; user-active only when focused and not idle (unreadable: focus alone); else what the automation gate holds", () => {
    const table: Array<[boolean, number | undefined, Hold["kind"] | undefined, Gate]> = [
      [false, 0, undefined, "ok"],
      [false, undefined, undefined, "ok"],
      [true, 20_000, undefined, "ok"],
      [true, 19_999, undefined, "user-active"],
      [true, undefined, undefined, "user-active"],
      [true, 0, "memory", "user-active"],
      [false, 0, "memory", "memory"],
      [true, 60_000, "memory", "memory"],
      [false, 0, "budget", "memory"], // the daemon keeps a request waiting for memory, not for an unknown gate
      [false, 0, "off", "off"],
    ];
    for (const [focused, idle, held, gate] of table) {
      expect([focused, idle, held, gateOf(focused, idle, held)]).toEqual([focused, idle, held, gate]);
    }
  });
});

describe("tab to show", () => {
  const tab = (group: string, id: string, label: string, active = false, claude = true): TabRef<string, string> => ({ group, tab: id, label, claude, active });

  it("none: no Claude Code tab carries the title (another tab with that label or a longer label does not count)", () => {
    expect(pickTab([tab("g0", "t0", "Fix the build", false, false), tab("g0", "t1", "Fix the build!")], "Fix the build", 1)).toEqual({ kind: "none", detail: "" });
  });

  it("untitled (the default label Claude Code): only when exactly one Claude Code tab carries it, else none (untitled)", () => {
    const one = [tab("g0", "t0", "Claude Code"), tab("g0", "t1", "Fix the build")];
    expect(pickTab(one, "Claude Code", 1)).toEqual({ kind: "reveal", ref: one[0], ambiguous: false });
    expect(pickTab([tab("g0", "t0", "Claude Code"), tab("g1", "t1", "Claude Code")], "Claude Code", 1)).toEqual({ kind: "none", detail: "untitled" });
    expect(pickTab([tab("g0", "t0", "Fix the build")], "Claude Code", 1)).toEqual({ kind: "none", detail: "untitled" });
  });

  it("one: that tab", () => {
    const tabs = [tab("g0", "t0", "Other", true), tab("g0", "t1", "Fix the build")];
    expect(pickTab(tabs, "Fix the build", 1)).toEqual({ kind: "reveal", ref: tabs[1], ambiguous: false });
  });

  it("several: one per try in tab order, active ones skipped, ambiguous", () => {
    const tabs = [tab("g0", "t0", "Fix the build", true), tab("g0", "t1", "Fix the build"), tab("g1", "t2", "Fix the build")];
    expect(pickTab(tabs, "Fix the build", 1)).toEqual({ kind: "reveal", ref: tabs[1], ambiguous: true });
    expect(pickTab(tabs, "Fix the build", 2)).toEqual({ kind: "reveal", ref: tabs[2], ambiguous: true });
  });

  it("goes to the tab recorded for the session, and to none that is known to hold another", () => {
    const known = (id: string, label: string, sid?: string) => ({ ...tab("g0", id, label), sid });
    const tabs = [known("t0", "Fix the build", "other"), known("t1", "Fix the build", "mine"), known("t2", "Fix the build")];
    expect(tabsFor(tabs, "mine", "Fix the build").map((t) => t.tab)).toEqual(["t1"]);
    expect(pickTab(tabsFor([known("t1", "Renamed since", "mine")], "mine", "Fix the build"), "Fix the build", 1)).toMatchObject({ kind: "reveal", ambiguous: false });
    expect(tabsFor(tabs, "third", "Fix the build").map((t) => t.tab)).toEqual(["t2"]);
  });

  it("already the active tab of its group: active", () => {
    expect(pickTab([tab("g0", "t0", "Fix the build", true)], "Fix the build", 1)).toEqual({ kind: "active", ambiguous: false });
    expect(pickTab([tab("g0", "t0", "Fix the build", true), tab("g1", "t1", "Fix the build", true)], "Fix the build", 2)).toEqual({
      kind: "active",
      ambiguous: true,
    });
  });
});

describe("focusing a tab group", () => {
  const COMMANDS = ["focusFirstEditorGroup", "focusSecondEditorGroup", "focusThirdEditorGroup"];
  /** Groups listed in creation order (tabGroups.all); like VS Code's, a focus command picks the group at its screen slot. */
  function editor(groups: Array<{ name: string; viewColumn: number }>) {
    let active = groups[0];
    const run = vi.fn(async (command: string) => {
      active = groups.find((g) => g.viewColumn === COMMANDS.indexOf(command) + 1) ?? active;
    });
    return { run, active: () => active };
  }

  it("uses the group's screen slot (viewColumn), not its place in creation order", async () => {
    const first = { name: "created first, now on the right", viewColumn: 2 };
    const split = { name: "split later, moved to the left", viewColumn: 1 };
    const e = editor([first, split]);
    await focusBySlot(first, COMMANDS, e.run, e.active);
    expect(e.run.mock.calls).toEqual([["focusSecondEditorGroup"]]);
    expect(e.active()).toBe(first);
  });

  it("throws when the group did not become active or has no focus command", async () => {
    const g = { viewColumn: 2 };
    await expect(focusBySlot(g, COMMANDS, async () => undefined, () => ({ viewColumn: 1 }))).rejects.toThrow("editor group 2 did not become active");
    await expect(focusBySlot({ viewColumn: 4 }, COMMANDS, async () => undefined, () => g)).rejects.toThrow("editor group 4 cannot be focused");
  });
});

describe("focus restore decision", () => {
  const memo = { activeGroup: "g1", group: "g0", groupTab: "t0", tab: "t5" };

  it("the shown tab is still its group's active tab in the active group: the former tab and group come back", () => {
    expect(restoreAfter(memo, "g0", "t5")).toEqual({ tab: "t0", group: "g1" });
  });

  it("the user changed the active tab or group, or the show never landed: nothing is touched", () => {
    expect(restoreAfter(memo, "g0", "t3")).toBeUndefined();
    expect(restoreAfter(memo, "g1", "t5")).toBeUndefined();
    expect(restoreAfter(memo, "g1", "t0")).toBeUndefined();
  });
});

describe("results", () => {
  it("keeps the newest 50; an answered id moves to the end", () => {
    let m = new Map<string, Served>();
    for (let i = 0; i < 51; i++) m = withServed(m, `r${i}`, done(SID, "opened", NOW_S + i));
    expect(m.size).toBe(50);
    expect([...m.keys()][0]).toBe("r1");
    m = withServed(m, "r1", done(SID, "failed", NOW_S + 60));
    expect(m.size).toBe(50);
    expect([...m.keys()].slice(-2)).toEqual(["r50", "r1"]);
  });

  it("come back from this window's last heartbeat: same storage, valid entries, oldest first", () => {
    const hb = heartbeat(STORAGE, "2.38.0", 1, NOW_S, "ok", new Map([["b", done(SID, "opened")], ["a", done(SID, "no-process", NOW_S - 5)]]));
    const raw = { ...hb, served: { ...hb.served, bad: { sid: SID, result: "maybe", detail: "", ts: 1 } } };
    expect([...servedFrom(raw, STORAGE).keys()]).toEqual(["a", "b"]);
    expect(servedFrom(raw, `${STORAGE}-2`).size).toBe(0);
    expect(servedFrom({ ...raw, v: 2 }, STORAGE).size).toBe(0);
    expect(servedFrom(undefined, STORAGE).size).toBe(0);
  });
});

describe("ContinuityServer", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-continuity-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const writeRequests = (...reqs: unknown[]) => fs.writeFileSync(path.join(dir, "requests.json"), JSON.stringify(file(...reqs)));
  const beatFile = () => JSON.parse(fs.readFileSync(path.join(dir, "ext", `${storageKey(STORAGE)}.json`), "utf8"));

  /** A window whose reveal lands `landMs` after the call (0: before the call returns, as VS Code's); a shown Claude tab gets its process 100 ms later. */
  function fakeWindow(landMs = 300) {
    const groups = new Map<string, { tabs: Array<{ id: string; label: string; claude: boolean; sid?: string }>; active: string }>([
      [
        "g0",
        {
          tabs: [
            { id: "editor", label: "notes.md", claude: false },
            { id: "c1", label: "Fix the build", claude: true, sid: SID },
            { id: "c2", label: "Write the docs", claude: true, sid: SID2 },
          ],
          active: "editor",
        },
      ],
      ["g1", { tabs: [{ id: "term", label: "Terminal", claude: false }], active: "term" }],
    ]);
    const state = { activeGroup: "g1", live: [] as LiveSession[], spawn: true, closes: true, exits: true };
    const calls: string[] = [];
    const group = (g: string) => groups.get(g) as { tabs: Array<{ id: string; label: string; claude: boolean; sid?: string }>; active: string };
    const land = (fn: () => void): void => {
      if (landMs === 0) fn();
      else setTimeout(fn, landMs);
    };
    const reveal = async (g: string, t: string): Promise<void> => {
      calls.push(`reveal ${g}/${t}`);
      land(() => {
        group(g).active = t;
        state.activeGroup = g;
        const sid = group(g).tabs.find((x) => x.id === t)?.sid;
        if (sid && state.spawn) setTimeout(() => state.live.push({ sessionId: sid, pid: 4242, entrypoint: "claude-vscode" }), 100);
      });
    };
    const focusGroup = async (g: string): Promise<void> => {
      calls.push(`focus ${g}`);
      land(() => (state.activeGroup = g));
    };
    const tabs = (): Array<TabRef<string, string>> =>
      [...groups].flatMap(([g, x]) => x.tabs.map((t) => ({ group: g, tab: t.id, label: t.label, claude: t.claude, active: x.active === t.id })));
    const closeTab = async (id: string): Promise<boolean> => {
      calls.push(`close ${id}`);
      if (!state.closes) return false;
      for (const x of groups.values()) {
        const sid = x.tabs.find((t) => t.id === id)?.sid;
        x.tabs = x.tabs.filter((t) => t.id !== id);
        if (sid && state.exits) setTimeout(() => (state.live = state.live.filter((s) => s.sessionId !== sid)), 700);
      }
      return true;
    };
    return { group, state, calls, reveal, focusGroup, closeTab, tabs, activeGroup: () => state.activeGroup, activeTabOf: (g: string) => groups.get(g)?.active };
  }

  /** A server over a fake window, activated `activatedAgoMs` ago (default: past the 60 s first-step delay). */
  function server(over: Partial<ServerDeps<string, string>> = {}, opts: { landMs?: number; activatedAgoMs?: number } = {}) {
    const win = fakeWindow(opts.landMs);
    const logs: string[] = [];
    const read = vi.fn(readText);
    const write = vi.fn(writeTextAtomic);
    const deps: ServerDeps<string, string> = {
      enabled: () => true,
      storage: STORAGE,
      version: "2.38.0",
      pid: 3203,
      dir,
      now: () => Date.now(),
      log: (m) => {
        logs.push(m);
      },
      read,
      write,
      liveSessions: () => win.state.live,
      livesOn: () => undefined,
      windowFocused: () => false,
      idleMs: async () => 0,
      remote: false,
      othersBusy: () => false,
      tabs: win.tabs,
      activeGroup: win.activeGroup,
      activeTabOf: win.activeTabOf,
      reveal: win.reveal,
      focusGroup: win.focusGroup,
      tabsSettled: () => undefined,
      closeTab: win.closeTab,
      userPresent: async () => true,
      gate: openGate(),
      ...over,
    };
    const t = Date.now();
    vi.setSystemTime(t - (opts.activatedAgoMs ?? 60_000));
    const srv = new ContinuityServer(deps);
    vi.setSystemTime(t);
    return { win, logs, read, write, srv };
  }

  /** Refresh cycles every `stepMs` for `ms`, as runtime.ts calls observe(). */
  async function cycles(srv: ContinuityServer<string, string>, ms: number, stepMs = 10_000): Promise<void> {
    for (let t = 0; t < ms; t += stepMs) {
      srv.observe();
      await vi.advanceTimersByTimeAsync(stepMs);
    }
  }

  const closeRequest = (id: string, over: Record<string, unknown> = {}) => request(id, SID, "Fix the build", { action: "close", ...over });
  const idle = (sid = SID, status: string | undefined = "idle"): LiveSession => ({ sessionId: sid, pid: 4242, entrypoint: "claude-vscode", status });

  it("closes the tab of a finished session without showing any tab, and waits for its process to end", async () => {
    const s = server();
    s.win.state.live = [idle()];
    writeRequests(closeRequest("c1"));
    await cycles(s.srv, 20_000);
    expect(s.win.calls).toEqual(["close c1"]);
    expect(beatFile().served.c1).toMatchObject({ sid: SID, result: "closed", detail: "" });
    expect(s.win.state.live).toEqual([]);
  });

  it("keeps the tab of a session that lives on another Mac and has no process here", async () => {
    const s = server({ livesOn: () => "m3" });
    writeRequests(closeRequest("c1"));
    await cycles(s.srv, 20_000);
    expect(s.win.calls).toEqual([]);
    expect(beatFile().served.c1).toMatchObject({ result: "kept", detail: "it runs on another Mac" });
  });

  it("closes only what is known to be the session's own tab, not the one left with its name", async () => {
    const run = async (holds: string | undefined, live: LiveSession[], settled: boolean | undefined = true) => {
      fs.rmSync(path.join(dir, "ext"), { recursive: true, force: true });
      const s = server({ tabsSettled: () => settled, tabs: () => s.win.tabs().map((t) => ({ ...t, sid: t.tab === "c1" ? holds : undefined })) });
      s.win.state.live = live;
      writeRequests(closeRequest("c1"));
      await cycles(s.srv, 20_000);
      return [s.win.calls.length, beatFile().served.c1?.result, beatFile().served.c1?.detail];
    };
    expect(await run(SID2, [idle(), idle(SID2, "busy")])).toEqual([0, "kept", "another session's tab"]);
    expect(await run(undefined, [idle(SID2, "busy")])).toEqual([0, "kept", "not known whose tab it is"]);
    expect(await run(undefined, [idle(), idle(SID2, "busy")])).toEqual([0, "kept", "not known whose tab it is"]); // its own tab was just closed, its process is about to end
    expect(await run(SID, [], false)).toEqual([0, undefined, undefined]); // postponed: the record can be from before the tabs last changed
    expect(await run(SID, [])).toEqual([1, "closed", ""]);
  });

  it("says so when the process of a closed tab stays", async () => {
    const s = server();
    s.win.state.live = [idle()];
    s.win.state.exits = false;
    writeRequests(closeRequest("c1"));
    await cycles(s.srv, 30_000);
    expect(beatFile().served.c1).toMatchObject({ result: "closed", detail: "process still running" });
  });

  it("keeps the tab its group shows, a busy session's, one of several with the title, and answers no-tab for a missing one", async () => {
    const keep = async (setup: (w: ReturnType<typeof fakeWindow>) => void, title = "Fix the build") => {
      fs.rmSync(path.join(dir, "ext"), { recursive: true, force: true });
      const s = server();
      s.win.state.live = [idle()];
      setup(s.win);
      writeRequests(closeRequest("c1", { title }));
      await cycles(s.srv, 20_000);
      expect(s.win.calls).toEqual([]);
      const { result, detail } = beatFile().served.c1;
      return [result, detail];
    };
    expect(await keep((w) => (w.group("g0").active = "c1"))).toEqual(["kept", "tab is showing"]);
    expect(await keep((w) => (w.state.live = [idle(SID, "busy")]))).toEqual(["kept", "session is busy"]);
    expect(await keep((w) => (w.state.live = [{ sessionId: SID, pid: 4242 }]))).toEqual(["kept", "session is of unknown status"]);
    expect(await keep((w) => w.group("g1").tabs.push({ id: "c9", label: "Fix the build", claude: true }))).toEqual(["kept", "ambiguous title"]);
    expect(await keep(() => undefined, "Gone")).toEqual(["no-tab", ""]);
  });

  it("closes nothing while the user is at this window, with the automation off, or once the daemon withdrew the request", async () => {
    const busy = server({ windowFocused: () => true });
    busy.win.state.live = [idle()];
    writeRequests(closeRequest("c1"));
    await cycles(busy.srv, 30_000);
    expect(busy.win.calls).toEqual([]);
    expect(beatFile()).toMatchObject({ gate: "user-active", served: {} });

    const off = server({ gate: openGate({ hold: async () => ({ kind: "off", reason: "tab automation is off" }) }) });
    await cycles(off.srv, 30_000);
    expect(off.win.calls).toEqual([]);

    const late = server({
      gate: openGate({
        hold: async () => {
          writeRequests();
          return undefined;
        },
      }),
    });
    writeRequests(closeRequest("c1"));
    await cycles(late.srv, 30_000);
    expect(late.win.calls).toEqual([]);
    expect(beatFile().served).toEqual({});
  });

  it("closes under memory pressure and after the shows, and a waiting close does not hold a limit wake back", async () => {
    const s = server({ gate: openGate({ hold: async () => ({ kind: "memory", reason: "memory is tight" }) }) });
    s.win.state.live = [idle()];
    writeRequests(closeRequest("c1"));
    await cycles(s.srv, 20_000);
    expect(s.win.calls).toEqual(["close c1"]);

    const waiting = server({ windowFocused: () => true });
    writeRequests(closeRequest("c2"));
    await cycles(waiting.srv, 20_000);
    expect(waiting.srv.pending()).toBe(false);

    const both = server();
    both.win.state.live = [idle(SID)];
    writeRequests(closeRequest("c3"), request("r1", SID2, "Write the docs"));
    await cycles(both.srv, 60_000);
    expect(both.win.calls[0]).toBe("reveal g0/c2");
    expect(both.win.calls).toContain("close c1");
  });

  it("reports a tab that stayed open as failed", async () => {
    const s = server();
    s.win.state.live = [idle()];
    s.win.state.closes = false;
    writeRequests(closeRequest("c1"));
    await cycles(s.srv, 20_000);
    expect(beatFile().served.c1).toMatchObject({ result: "failed", detail: "the tab stayed open" });
  });

  it("records when the user last looked at a Claude Code tab: 5 s in front of a focused window with somebody there", async () => {
    let focused = true;
    let present = true;
    const over = { windowFocused: () => focused, userPresent: async () => present };
    const s = server(over);
    s.win.state.activeGroup = "g0";
    await cycles(s.srv, 30_000, 1_000);
    expect(beatFile().viewed).toEqual({}); // an editor is in front
    s.win.group("g0").active = "c1";
    await cycles(s.srv, 30_000, 1_000);
    const seen = beatFile().viewed["Fix the build"];
    expect(seen).toBeGreaterThan(NOW_S);
    present = false;
    await cycles(s.srv, 30_000, 1_000);
    present = true;
    focused = false;
    await cycles(s.srv, 30_000, 1_000);
    expect(beatFile().viewed).toEqual({ "Fix the build": seen });
    focused = true;
    const again = server(over); // a reload keeps what the heartbeat holds
    again.win.state.activeGroup = "g0";
    await cycles(again.srv, 20_000, 1_000);
    expect(beatFile().viewed).toEqual({ "Fix the build": seen });
  });

  it("makes the session's existing tab active, waits for its process, then puts the group's tab and the active group back", async () => {
    const s = server();
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
    expect(s.win.activeTabOf("g0")).toBe("editor"); // the reveal has not landed yet
    await vi.advanceTimersByTimeAsync(500); // landed at 0.3 s, process at 0.4 s, seen at 0.5 s
    expect(s.win.calls).toEqual(["reveal g0/c1", "reveal g0/editor", "focus g1"]);
    await vi.advanceTimersByTimeAsync(300);
    expect([s.win.state.activeGroup, s.win.activeTabOf("g0")]).toEqual(["g1", "editor"]);
    expect(beatFile()).toEqual({
      v: 1,
      storage: STORAGE,
      version: "2.38.0",
      pid: 3203,
      ts: NOW_S,
      enabled: true,
      gate: "ok",
      served: { r1: { sid: SID, result: "opened", detail: "", ts: NOW_S } },
      viewed: {},
    });
    expect(s.logs).toContain("continuity: 0b563428 opened after 0.5s pid=4242, try 1/2, request r1");
  });

  it("leaves the tabs alone when the user changed the active tab during the wait", async () => {
    const s = server();
    s.win.state.spawn = false;
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(1_000);
    s.win.group("g0").active = "c2";
    await vi.advanceTimersByTimeAsync(19_000);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
    expect(beatFile().served.r1).toEqual({ sid: SID, result: "no-process", detail: "", ts: NOW_S + 20 });
  });

  it("a reveal that lands before the call returns: what was active before the show comes back (the memo is taken before it)", async () => {
    const s = server({}, { landMs: 0 });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(500);
    expect(s.win.calls).toEqual(["reveal g0/c1", "reveal g0/editor", "focus g1"]);
    expect([s.win.state.activeGroup, s.win.activeTabOf("g0")]).toEqual(["g1", "editor"]);
    expect(beatFile().served.r1).toMatchObject({ result: "opened" });
  });

  it("the first step waits 60 s after activation; the heartbeat is written from the start", async () => {
    const s = server({}, { activatedAgoMs: 0 });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(beatFile()).toMatchObject({ ts: NOW_S, gate: "ok", served: {} });
    await cycles(s.srv, 60_000);
    expect(s.win.calls).toEqual([]);
    expect(s.srv.pending()).toBe(true); // the limit-stopped wakes wait for it meanwhile
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
  });

  it.each<[string, WindowUse]>([
    ["focused, active false, the user typing in a tab", { focused: true, active: false }],
    ["focused and active", { focused: true, active: true }],
  ])("a remote window (%s): nothing acts until it loses the focus", async (_name, use) => {
    let win = use;
    const idle = new WindowIdle(() => win, () => Date.now());
    const s = server({ windowFocused: () => win.focused, idleMs: async () => idle.idleMs() });
    writeRequests(request("r1"));
    await cycles(s.srv, 10 * 60_000);
    expect(s.win.calls).toEqual([]);
    expect(beatFile()).toMatchObject({ gate: "user-active", served: {} });
    win = { focused: false, active: false };
    idle.observe();
    await cycles(s.srv, 20_000);
    expect(s.win.calls[0]).toBe("reveal g0/c1");
  });

  it("skips the restore while the user types in this window (focused, input idle under 2 s)", async () => {
    let focused = false;
    let idle: number | undefined = 60_000;
    const s = server({ windowFocused: () => focused, idleMs: async () => idle });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(400);
    focused = true; // the user came back during the wait
    idle = 500;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
    expect(s.logs).toContain("continuity: tab restore skipped, the user is typing");
    expect(beatFile().served.r1).toMatchObject({ result: "opened" });
  });

  it("restores when the window is focused but input idle cannot be read", async () => {
    let focused = false;
    const s = server({ windowFocused: () => focused, idleMs: async () => undefined });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(400);
    focused = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.win.calls).toEqual(["reveal g0/c1", "reveal g0/editor", "focus g1"]);
  });

  it("checks the focus again right before the show: focused with input not idle is user-active and uses no try", async () => {
    let focused = false;
    let gateChecks = 0;
    const check = async (): Promise<Hold | undefined> => {
      if (++gateChecks === 2) focused = true; // the user clicks into the window during the step's gate check
      return undefined;
    };
    const s = server({
      windowFocused: () => focused,
      idleMs: async () => 5_000,
      gate: openGate({ hold: check, admit: check }),
    });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual([]);
    expect(beatFile()).toMatchObject({ gate: "user-active", served: {} });
    focused = false;
    await cycles(s.srv, 20_000);
    expect(s.win.calls[0]).toBe("reveal g0/c1");
    expect(s.logs.filter((l) => l.startsWith("continuity: gate") || l.includes("request r1"))).toEqual([
      "continuity: gate ok",
      "continuity: gate user-active (was ok)",
      "continuity: gate ok (was user-active)",
      "continuity: 0b563428 opened after 0.5s pid=4242, try 1/2, request r1",
    ]);
  });

  const withIdle = (ms: number, ageS: number): void =>
    fs.writeFileSync(path.join(dir, "requests.json"), JSON.stringify({ ...file(request("r1")), idle: { ms, ts: Math.floor(Date.now() / 1000) - ageS } }));

  it.each<[string, boolean, boolean, number, number, boolean]>([
    ["a remote window left focused, nobody at the keyboard for 5 min: shows", true, false, 300_000, 20, true],
    ["a pause under a minute does not count", true, false, 59_000, 20, false],
    ["a reading older than 45 s does not count", true, false, 300_000, 60, false],
    ["a click or key in the workbench within the last minute wins", true, true, 300_000, 20, false],
    ["a local window reads its own keyboard only", false, false, 300_000, 20, false],
  ])("the keyboard's idle time from the daemon: %s", async (_name, remote, present, ms, ageS, shows) => {
    const s = server({ remote, windowFocused: () => true, idleMs: async () => 0, userPresent: async () => present });
    withIdle(ms, ageS);
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.win.calls[0]).toBe(shows ? "reveal g0/c1" : undefined);
    expect(beatFile().gate).toBe(shows ? "ok" : "user-active");
  });

  it("an untitled request answers no-tab (untitled) when not exactly one tab carries the default label", async () => {
    const s = server();
    s.win.group("g0").tabs.push({ id: "u1", label: "Claude Code", claude: true, sid: SID }, { id: "u2", label: "Claude Code", claude: true, sid: SID2 });
    writeRequests(request("r1", SID, "Claude Code"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual([]);
    expect(beatFile().served.r1).toEqual({ sid: SID, result: "no-tab", detail: "untitled", ts: NOW_S });
    expect(s.logs).toContain("continuity: 0b563428 no-tab (untitled), request r1");
  });

  it("no Claude Code tab with the title: no-tab, nothing shown, final; the next request is served in the same step", async () => {
    const s = server();
    writeRequests(request("r1", SID, "Closed tab"), request("r2", SID2, "Write the docs"));
    await cycles(s.srv, 60_000);
    expect(s.win.calls.filter((c) => !c.endsWith("/editor") && !c.startsWith("focus"))).toEqual(["reveal g0/c2"]);
    expect(beatFile().served.r1).toEqual({ sid: SID, result: "no-tab", detail: "", ts: NOW_S });
    expect(s.logs.filter((l) => l.includes("request r1"))).toEqual(["continuity: 0b563428 no-tab, request r1"]);
  });

  it("a session whose process already runs is opened (already live) without showing anything", async () => {
    const s = server();
    s.win.state.live.push({ sessionId: SID, pid: 77, entrypoint: "claude-vscode" });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual([]);
    expect(beatFile().served.r1).toEqual({ sid: SID, result: "opened", detail: "already live", ts: NOW_S });
    expect(s.logs).toContain("continuity: 0b563428 opened (already live) pid=77, request r1");
  });

  it("two tries per request: no-process, then failed; never a third", async () => {
    const s = server();
    s.win.state.spawn = false;
    writeRequests(request("r1"));
    await cycles(s.srv, 120_000);
    expect(s.win.calls.filter((c) => c === "reveal g0/c1")).toHaveLength(2);
    expect(beatFile().served.r1).toMatchObject({ result: "failed", detail: "no process" });
    expect(s.logs.filter((l) => l.includes("request r1"))).toEqual([
      "continuity: 0b563428 no-process after 20.0s, try 1/2, request r1",
      "continuity: 0b563428 failed (no process) after 20.0s, try 2/2, request r1",
    ]);
  });

  it("several tabs with the title: one per try in tab order, ambiguous title", async () => {
    const s = server();
    s.win.state.spawn = false;
    s.win.group("g1").tabs.push({ id: "c3", label: "Fix the build", claude: true, sid: SID });
    writeRequests(request("r1"));
    await cycles(s.srv, 120_000);
    expect(s.win.calls.filter((c) => c.endsWith("/c1") || c.endsWith("/c3"))).toEqual(["reveal g0/c1", "reveal g1/c3"]);
    expect(beatFile().served.r1).toMatchObject({ result: "failed", detail: "ambiguous title" });
  });

  it("the tab is already its group's active tab and the session has no process: no-process without showing anything", async () => {
    const s = server();
    s.win.group("g0").active = "c1";
    writeRequests(request("r1"));
    await cycles(s.srv, 20_000);
    expect(s.win.calls).toEqual([]);
    expect(s.logs.filter((l) => l.includes("request r1"))).toEqual([
      "continuity: 0b563428 no-process (tab already active), try 1/2, request r1",
      "continuity: 0b563428 failed (tab already active), try 2/2, request r1",
    ]);
  });

  it("an error while showing the tab fails the request at once", async () => {
    const s = server({
      reveal: async () => {
        throw new Error("editor group 9 cannot be focused");
      },
    });
    writeRequests(request("r1"));
    await cycles(s.srv, 40_000);
    expect(s.win.calls).toEqual([]); // nothing else changes: no restore
    expect([s.win.state.activeGroup, s.win.activeTabOf("g0")]).toEqual(["g1", "editor"]);
    expect(beatFile().served.r1).toMatchObject({ result: "failed", detail: "editor group 9 cannot be focused" });
    expect(s.logs.filter((l) => l.includes("request r1"))).toEqual([
      "continuity: 0b563428 failed (editor group 9 cannot be focused) after 0.0s, try 1/2, request r1",
    ]);
  });

  it("waits while this window is focused and input is not idle; the heartbeat names the gate, each change is logged once", async () => {
    let focused = true;
    const s = server({ windowFocused: () => focused, idleMs: async () => 5_000 });
    writeRequests(request("r1"));
    await cycles(s.srv, 40_000);
    expect(s.win.calls).toEqual([]);
    expect(beatFile().gate).toBe("user-active");
    focused = false;
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
    expect(s.logs.filter((l) => l.startsWith("continuity: gate"))).toEqual(["continuity: gate user-active", "continuity: gate ok (was user-active)"]);
  });

  it("waits while the automation gate holds (memory, the spawn budget, tab automation off): no try is used; a budget hold reads as memory, so the daemon keeps the request", async () => {
    let held: Hold | undefined = { kind: "memory", reason: "memory pressure 2" };
    const gate = openGate({ hold: async () => held, admit: async () => held });
    const s = server({ gate });
    writeRequests(request("r1"));
    await cycles(s.srv, 40_000);
    expect(beatFile().gate).toBe("memory");
    held = { kind: "budget", reason: "3 wakes in 5 min" };
    await cycles(s.srv, 20_000);
    expect(beatFile().gate).toBe("memory");
    held = { kind: "off", reason: "tab automation is off" };
    await cycles(s.srv, 20_000);
    expect(beatFile().gate).toBe("off");
    expect(beatFile().served).toEqual({});
    expect(s.win.calls).toEqual([]);
    expect(gate.spent).toBe(0);
    held = undefined;
    await cycles(s.srv, 10_000);
    expect(s.win.calls[0]).toBe("reveal g0/c1");
    expect(gate.spent).toBe(1); // a show counts against the spawn budget
  });

  it("checks the gate again right before the restore: tab automation turned off leaves the tabs as they are", async () => {
    const s = server({ gate: openGate({ beforeRestore: async () => ({ kind: "off", reason: "tab automation is off" }) }) });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(800);
    expect(s.win.calls).toEqual(["reveal g0/c1"]); // shown, never put back
    expect(s.logs).toContain("continuity: tab restore skipped (tab automation is off)");
    expect(s.logs).toContain("continuity: 0b563428 opened after 0.5s pid=4242, try 1/2, request r1");
  });

  it("a configuration change while the gate checks run cancels the show before the reveal: nothing shown or spent, no try used", async () => {
    const gate = openGate();
    let first = true;
    gate.admit = async () => {
      if (first) gate.abort("continuityChannel is off"); // the change lands while the checks await
      first = false;
      return undefined;
    };
    const s = server({ gate });
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual([]);
    expect(gate.spent).toBe(0);
    expect(s.logs).toContain("continuity: 0b563428 cancelled before the show (continuityChannel is off), request r1");
    expect(beatFile().served).toEqual({});
  });

  it("turning the channel or tab automation off during the wait cancels the show: no restore, no try used", async () => {
    let on = true;
    const gate = openGate();
    const s = server({ gate, enabled: () => on });
    s.win.state.spawn = false; // no process: the show waits up to 20 s
    writeRequests(request("r1"));
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(5_000);
    on = false;
    gate.abort("continuityChannel is off");
    await vi.advanceTimersByTimeAsync(500);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
    expect(s.logs).toContain("continuity: 0b563428 cancelled (continuityChannel is off), tabs left as they are, request r1");
    expect(beatFile().served).toEqual({});
  });

  it("waits while a limit-stopped tab wake runs and meanwhile asks the waker to let it go first", async () => {
    let wakeRuns = true;
    const s = server({ othersBusy: () => wakeRuns });
    writeRequests(request("r1"));
    await cycles(s.srv, 20_000);
    expect(s.win.calls).toEqual([]);
    expect(s.srv.pending()).toBe(true);
    wakeRuns = false;
    s.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.win.calls).toEqual(["reveal g0/c1"]);
  });

  it("writes a heartbeat every 15 s", async () => {
    const s = server();
    await cycles(s.srv, 46_500, 1_500);
    expect(s.write).toHaveBeenCalledTimes(4); // at 0, 15, 30 and 45 s
    expect(beatFile()).toEqual({ v: 1, storage: STORAGE, version: "2.38.0", pid: 3203, ts: NOW_S + 45, enabled: true, gate: "ok", served: {}, viewed: {} });
  });

  it("a reloaded window brings back the results of its last heartbeat and does not serve them again", async () => {
    const first = server();
    first.win.state.live.push({ sessionId: SID, pid: 77 });
    writeRequests(request("r1"));
    first.srv.observe();
    await vi.advanceTimersByTimeAsync(0);
    first.srv.dispose();
    const second = server();
    second.srv.observe();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.logs[0]).toBe(`continuity: channel on key=${storageKey(STORAGE)} pid=3203 served=1`);
    expect(second.win.calls).toEqual([]);
    expect(beatFile().served.r1).toMatchObject({ result: "opened", detail: "already live" });
  });

  it("setting off: nothing is read, written, shown or logged", async () => {
    const s = server({ enabled: () => false });
    writeRequests(request("r1"));
    await cycles(s.srv, 120_000);
    expect(s.srv.pending()).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.write).not.toHaveBeenCalled();
    expect(s.win.calls).toEqual([]);
    expect(s.logs).toEqual([]);
    expect(fs.existsSync(path.join(dir, "ext"))).toBe(false);
  });

  it("no folder open (no storage directory): the channel is off in that window", async () => {
    const s = server({ storage: undefined });
    writeRequests(request("r1"));
    await cycles(s.srv, 30_000);
    expect(s.read).not.toHaveBeenCalled();
    expect(s.write).not.toHaveBeenCalled();
    expect(s.logs).toEqual(["continuity: channel off in this window (no folder open)"]);
  });

  it("writes atomically (0600, folders created, no temp file left) and reads a missing file as undefined", () => {
    const f = path.join(dir, "ext", "k.json");
    writeTextAtomic(f, "{}");
    writeTextAtomic(f, '{"a":1}');
    expect(readText(f)).toBe('{"a":1}');
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(dir, "ext"))).toEqual(["k.json"]);
    expect(readText(path.join(dir, "missing.json"))).toBeUndefined();
  });
});
