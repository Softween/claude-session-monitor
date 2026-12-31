import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => {
  class TabInputWebview {
    constructor(readonly viewType: string) {}
  }
  return { TabInputWebview, groups: [] as any[], ran: [] as unknown[][], asked: [] as unknown[][], warned: [] as string[], terminals: 0, answer: undefined as string | undefined };
});
vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => `${real.tmpdir()}/csm-remote-tabs-test-home-${process.pid}` };
});
vi.mock("vscode", () => ({
  TabInputWebview: editor.TabInputWebview,
  ProgressLocation: { Window: 10 },
  commands: { executeCommand: async (...args: unknown[]) => void editor.ran.push(args), getCommands: async () => [] },
  workspace: { workspaceFolders: [{ uri: { fsPath: "/work" } }] },
  window: {
    terminals: [],
    createTerminal: () => (editor.terminals++, { show() {}, processId: Promise.resolve(undefined) }),
    onDidCloseTerminal: () => ({ dispose() {} }),
    showInformationMessage: async (...args: unknown[]) => (editor.asked.push(args), editor.answer),
    setStatusBarMessage: () => {},
    showWarningMessage: (text: string) => void editor.warned.push(text),
    withProgress: (_options: unknown, task: () => unknown) => task(),
    tabGroups: {
      get all() {
        return editor.groups;
      },
      get activeTabGroup() {
        return editor.groups[0];
      },
    },
  },
}));

import { limitedToResume } from "../src/autoResume";
import { BurnTracker } from "../src/burnTracker";
import { MOVED } from "../src/closingBuckets";
import { HOME } from "../src/core";
import { Dismissals } from "../src/dismissals";
import { TabSessions } from "../src/editorRecord";
import { sessionOpener } from "../src/features/openSession";
import { remoteCommands } from "../src/features/remoteCommands";
import { transcriptScans } from "../src/features/scans";
import { sessionList, type SessionListDeps } from "../src/features/sessions";
import { BusyClock } from "../src/health";
import type { Kernel } from "../src/kernel/features";
import { SessionTerminals } from "../src/kernel/sessionTerminals";
import { MachineLink } from "../src/machines";
import { moveHere, whereabouts } from "../src/openHere";
import { computerOf, defaultCapabilities, type SessionView } from "../src/providers/types";
import { OWNERS_DIR, REMOTE_TAB, REMOTE_TAB_LOG, livesOn, openFromMac } from "../src/remoteTabs";
import { stageGuard } from "../src/safeStage";
import { nodeProbes, readLiveSessions } from "../src/wakeTabs";

const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TITLE = "WEBSHOP s2 - checkout and payments";
const NOW = Math.floor(Date.now() / 1000);
const iso = (sec: number): string => new Date(sec * 1000).toISOString();

const put = (file: string, doc: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
};
const claude = (...parts: string[]): string => path.join(HOME, ".claude", ...parts);
const owner = (sid: string, doc: unknown = { mac: "main", here: false, epoch: 1, at: NOW }): void => put(path.join(OWNERS_DIR, `${sid}.json`), doc);
/** The record of a process of this computer; `remote`: it relays the tab of a session on that Mac. */
const record = (sid: string, over: Record<string, unknown> = {}, pid = process.pid): void =>
  put(claude("sessions", `${pid}.json`), { pid, sessionId: sid, entrypoint: "claude-vscode", status: "idle", statusUpdatedAt: (NOW - 5) * 1000, remote: "main", ...over });

const USER = { type: "user", entrypoint: "claude-vscode", cwd: "/work", message: { content: [{ type: "text", text: "go on" }] } };
const DONE = {
  type: "assistant",
  requestId: "r1",
  cwd: "/work",
  message: { id: "m1", model: "claude-opus-4-8", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 500 } },
};
const LIMIT = {
  type: "assistant",
  isApiErrorMessage: true,
  apiErrorStatus: 429,
  message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your session limit · resets 9pm" }] },
};
const transcript = (sid: string): string => claude("projects", "-work", `${sid}.jsonl`);
const write = (sid: string, lines: object[] = [USER, DONE], ago = 60): void => {
  const all = [{ type: "custom-title", customTitle: TITLE, sessionId: sid }, ...lines.map((l, i) => ({ sessionId: sid, timestamp: iso(NOW - ago + i), ...l }))];
  put(transcript(sid), all.map((l) => `${JSON.stringify(l)}\n`).join(""));
};

/** The snapshot of the Mac "main", shown as "desk"; `rows`: its own panel lists them right now. */
function peer(sessions: { sid: string; status: string; moved?: number; handedOver?: boolean }[], rows?: Record<string, unknown>[]): void {
  const panel = rows ? { panel: { v: 1, ts: NOW, rows } } : {};
  const snap = { v: 1, ts: NOW, machine: "main", label: "desk", sessions: sessions.map((s) => ({ name: TITLE, cwd: "/work", ...s })), ...panel };
  put(claude("state", "macpair", "peer.json"), { ...snap, other_label: "rack" });
  put(claude("state", "macpair", "peers", "main.json"), snap);
}
const panelRow = (sid: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  provider: "claude", sessionId: sid, title: TITLE, bucket: "working", sub: "working", lastActivityMs: NOW * 1000, account: "ann@example.com", ...over,
});

const showTabs = (...labels: string[]): void => {
  const tabs = labels.map((label) => ({ label, input: new editor.TabInputWebview("mainThreadWebview-claudeVSCodePanel") }));
  editor.groups = [{ viewColumn: 1, isActive: true, tabs }];
};

const kernel = {
  host: { workspaceCwd: () => undefined, configuration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  config: { claudeEnabled: () => true, codexEnabled: () => false, enabledProviders: () => ["claude"], continuity: () => false },
  ctx: { subscriptions: [] },
  allowed: () => false,
  log: () => {},
} as unknown as Kernel;

interface ListOptions {
  sids?: string[]; // what the scan for recent transcripts found
  worksOn?: string[];
  record?: () => { label: string; sid?: string }[] | undefined; // what VS Code recorded of the tabs
  dismissals?: Dismissals;
  over?: Partial<Kernel>;
}

const dismissed = (): Dismissals => new Dismissals({ get: (_key: string, fallback: unknown) => fallback, update: async () => {} } as never);

/** The real list of one window over the files of this test's home folder. */
function windowList({ sids = [SID], worksOn = [], record: recorded = () => undefined, dismissals = dismissed(), over = {} }: ListOptions = {}) {
  const failed: unknown[] = [];
  const sessions = sessionList({ ...kernel, ...over }, {
    stages: { ...stageGuard(() => {}), fail: (_stage: string, e: unknown) => void failed.push(e) },
    accounts: { file: { accounts: [] } },
    terminals: { resumed: { livePids: () => new Map() } },
    dismissals,
    tabSessions: new TabSessions<any>({ tabs: recorded, mtimeMs: Infinity }),
    recent: () => sids.map((sessionId) => ({ sessionId, path: transcript(sessionId), mtimeMs: Date.now() })),
    workspaceOnly: () => false,
    openElsewhere: () => new Set(),
    attached: () => true,
    worksOn: () => worksOn,
    openTabsChanged: () => {},
  } as unknown as SessionListDeps);
  const refresh = async () => {
    const found = (await sessions.collect({ now: Date.now() / 1000, clock: new BusyClock(), disposed: () => false } as never))!;
    expect(failed).toEqual([]);
    return found;
  };
  return { sessions, refresh };
}

/** One refresh of it; `refreshes`: how many before that one. */
async function list(sids = [SID], refreshes = 0, worksOn: string[] = []) {
  const { sessions, refresh } = windowList({ sids, worksOn });
  for (let i = 0; i < refreshes; i++) await refresh();
  return { ...(await refresh()), rows: sessions.rows(), listedOn: sessions.listedOn };
}

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(OWNERS_DIR, { recursive: true }); // remote-tab is installed
  Object.assign(editor, { groups: [], ran: [], asked: [], warned: [], terminals: 0, answer: undefined });
});
afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }));
afterEach(() => void vi.restoreAllMocks());

describe("the list", () => {
  it("shows a session with its tab here once, with the state and the name of the Mac that runs it", async () => {
    write(SID);
    owner(SID);
    record(SID, { status: "busy" });
    peer([{ sid: SID, status: "idle" }], [panelRow(SID, { bucket: "attention", sub: "your turn", lastActivityMs: (NOW + 50) * 1000 })]);
    const { shown, rows, shared } = await list();
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ sessionId: SID, title: TITLE, bucket: "working", runsOn: "desk", account: "ann@example.com", capabilities: { resume: false, kill: false, transcript: true } });
    expect(shown[0].machine).toBeUndefined();
    expect(shown[0].pid).toBeUndefined();
    expect(shown[0].tooltip).toContain("computer: desk");
    expect(computerOf(shown[0], "rack")).toBe("desk");
    expect(rows[0].runsOn).toBe("desk"); // what a click and the automations read
    expect(shared).toEqual([]); // the panel there reports it to the phone
  });

  it.each([
    ["busy", [USER, DONE], "working", "working"],
    ["idle", [USER, DONE], "attention", "your turn"],
    ["idle", [USER], "attention", "your turn"], // the record is ahead of the copied transcript
    ["waiting", [USER], "attention", "waiting for you"],
    ["idle", [USER, LIMIT], "limited", "session limit"],
    ["busy", [USER, LIMIT], "working", "working"], // it was sent on, the copy has not got the line yet
    [undefined, [USER, DONE], "attention", "your turn"], // a CLI that records no state
  ])("reads the state %s, case %#", async (status, lines, bucket, sub) => {
    write(SID, lines);
    record(SID, { status });
    expect((await list()).shown.map((v) => [v.bucket, v.sub])).toEqual([[bucket, sub]]);
  });

  it("calls a session interrupted whose process started again in the middle of a turn", async () => {
    write(SID, [USER]);
    record(SID, { statusUpdatedAt: (NOW - 40) * 1000 });
    expect((await list()).shown.map((v) => v.sub)).toEqual(["interrupted"]);
  });

  it("lists a session whose tab is here also when the scan for recent transcripts does not name it", async () => {
    write(SID);
    owner(SID);
    record(SID);
    peer([{ sid: SID, status: "idle" }], [panelRow(SID)]);
    const { shown, rows } = await list([]);
    expect(shown.map((v) => [v.sessionId, v.machine, v.runsOn])).toEqual([[SID, undefined, "desk"]]);
    expect(rows).toHaveLength(1);
  });

  it("shows the other Mac's row until the transcript of a new tab has come over", async () => {
    record(SID, { status: "busy" });
    peer([{ sid: SID, status: "busy" }]);
    expect((await list([])).shown.map((v) => [v.machine, v.sub])).toEqual([["desk", "working"]]);
    record(SID);
    expect((await list([])).shown).toEqual([]); // idle and nothing written: an empty tab
    peer([{ sid: SID, status: "idle" }], [panelRow(SID, { bucket: "attention", sub: "your turn" })]);
    expect((await list([])).shown.map((v) => [v.machine, v.sub])).toEqual([["desk", "your turn"]]); // its own Mac's panel knows better: only the copy is missing
  });

  it.each([
    ["ended", undefined],
    ["idle", undefined],
    ["working", 999_999],
  ])("a hook record from before the move (%s) does not bring it back without a tab", async (state, pid) => {
    write(SID, [USER, DONE], 5);
    owner(SID);
    record(OTHER, { remote: undefined });
    put(claude("session-monitor", `${SID}.json`), { session_id: SID, provider: "claude", state, event: "Stop", ts: NOW - 3000, cwd: "/work", transcript_path: transcript(SID), pid });
    expect((await list()).rows).toEqual([]);
    showTabs(TITLE);
    expect((await list()).rows.map((v) => [v.runsOn, v.sub])).toEqual([["main", "your turn"]]);
  });

  it("shows it at work while its tab waits here to be shown and the turn goes on over there", async () => {
    write(SID, [USER]);
    owner(SID);
    record(OTHER, { remote: undefined });
    showTabs(TITLE);
    peer([{ sid: SID, status: "busy" }], [panelRow(SID)]);
    const { shown, rows } = await list();
    expect(shown.map((v) => [v.machine, v.runsOn, v.sub])).toEqual([[undefined, "desk", "working"]]);
    expect(rows[0]).toMatchObject({ sub: "working", capabilities: { resume: false } });
    peer([{ sid: SID, status: "idle" }]);
    expect((await list()).shown.map((v) => v.sub)).toEqual(["interrupted"]);
  });

  it("says that the session went on in a new tab, which only the panel of its own Mac knows", async () => {
    write(SID);
    owner(SID);
    record(SID);
    peer([{ sid: SID, status: "idle" }], [panelRow(SID, { bucket: "attention", sub: MOVED })]);
    expect((await list()).shown.map((v) => [v.runsOn, v.machine, v.sub])).toEqual([["desk", undefined, MOVED]]);
  });

  it("says so too when no panel runs there: macpair brings the mark, and what was written since counts", async () => {
    write(SID, [USER, DONE], 60);
    owner(SID);
    record(SID);
    const sub = async (moved: number, handedOver = false): Promise<string[]> => {
      peer([{ sid: SID, status: "idle", moved, handedOver }]);
      return (await list([SID], 1)).shown.map((v) => v.sub);
    };
    expect(await sub(NOW - 30)).toEqual([MOVED]);
    expect(await sub(NOW - 59.5)).toEqual(["your turn"]); // it answered since
    expect(await sub(NOW - 59.5, true)).toEqual([MOVED]); // one that gave its work away still answers other sessions
    expect(await sub(NOW - 90, true)).toEqual(["your turn"]); // the user wrote in it since
  });

  it("keeps it from the other Macs and gives it to the phone while no panel there lists it", async () => {
    write(SID);
    record(SID);
    peer([{ sid: SID, status: "idle" }]);
    const { shared, shown } = await list();
    expect(shared.map((v) => v.sessionId)).toEqual([SID]);
    expect(shown.map((v) => [v.sessionId, v.machine])).toEqual([[SID, undefined]]);
    const file = path.join(HOME, "rows.json");
    await new MachineLink(path.join(HOME, "peer.json"), file).write(shared, Date.now());
    expect(JSON.parse(fs.readFileSync(file, "utf8")).rows).toEqual([]);
  });

  it("shows the row of its own Mac when there is only a copy here", async () => {
    write(SID, [USER, DONE], 5);
    owner(SID);
    peer([{ sid: SID, status: "busy" }], [panelRow(SID, { lastActivityMs: (NOW - 100) * 1000 })]);
    expect((await list()).shown.map((v) => [v.machine, v.machineId, v.bucket])).toEqual([["desk", "main", "working"]]);
  });

  it("shows the row of the Mac that runs it instead of the ended copy of a move that broke off", async () => {
    vi.spyOn(kernel.host, "configuration").mockReturnValue({ get: (key: string, fallback: unknown) => (key === "showEnded" ? true : fallback) } as never);
    write(SID, [USER, DONE], 5);
    record(OTHER, { remote: undefined });
    expect((await list()).shown.map((v) => v.bucket)).toEqual(["ended"]);
    peer([{ sid: SID, status: "idle" }], [panelRow(SID, { bucket: "attention", sub: "your turn", lastActivityMs: (NOW - 100) * 1000 })]);
    const { shown, listedOn } = await list();
    expect(shown.map((v) => [v.machine, v.sub])).toEqual([["desk", "your turn"]]);
    expect([listedOn(row().key), listedOn("claude:other")]).toEqual(["desk", undefined]);
    owner(SID, { mac: "rack", here: true }); // this Mac took it over, the other one does not know yet
    expect((await list()).shown.map((v) => [v.machine, v.bucket])).toEqual([[undefined, "ended"]]);
  });

  it("shows this Mac's row while its tab waits here without a process", async () => {
    write(SID);
    record(OTHER, { remote: undefined });
    owner(SID);
    showTabs(TITLE);
    peer([{ sid: SID, status: "idle" }]);
    const { shown } = await list();
    expect(shown.map((v) => [v.machine, v.runsOn, v.machineId, v.sub])).toEqual([[undefined, "desk", "main", "your turn"]]);
    expect(shown[0].capabilities.resume).toBe(false);
  });

  it("leaves out an empty tab, also when macpair lists it", async () => {
    write(SID, [{ type: "system", subtype: "init" }], 3600);
    record(SID);
    peer([{ sid: SID, status: "idle" }]);
    expect((await list()).shown).toEqual([]);
  });

  it("does not take the tab of a running session for that of a closed one with its name", async () => {
    write(SID);
    write(OTHER);
    record(SID);
    showTabs(TITLE);
    expect((await list([OTHER, SID])).shown.map((v) => v.sessionId)).toEqual([SID]);
  });

  it("changes nothing for a session that came back to this Mac", async () => {
    write(SID);
    owner(SID, { mac: "rack", here: true, epoch: 3, at: NOW });
    record(SID, { remote: undefined });
    peer([{ sid: SID, status: "busy" }], [panelRow(SID)]);
    const { rows, shown } = await list();
    expect(rows[0].capabilities.resume).toBe(true);
    expect(rows[0].runsOn).toBeUndefined();
    expect(shown.map((v) => v.machine)).toEqual(["desk"]); // two Macs know it: where it was active last
  });

  it("offers no resume for a session whose owner file it cannot read", async () => {
    write(SID);
    record(SID, { remote: undefined });
    owner(SID, "{");
    expect((await list()).rows.map((v) => [v.runsOn, v.capabilities.resume])).toEqual([["another Mac", false]]);
  });
});

it("a dismissed session of another Mac stays away until it is active again", async () => {
  const at = Date.now() - 30_000;
  peer([], [panelRow(SID, { bucket: "attention", sub: "your turn", lastActivityMs: at - 1000 })]);
  const dismissals = dismissed();
  const w = windowList({ sids: [], dismissals });
  const seen = async () => (await w.refresh()).shown.map((v) => v.machine);
  expect(await seen()).toEqual(["desk"]);
  await dismissals.dismiss([row().key], at);
  expect(await seen()).toEqual([]);
  peer([], [panelRow(SID, { lastActivityMs: at + 1000 })]);
  expect(await seen()).toEqual(["desk"]);
});

describe("a tab that is closed here", () => {
  const YOURS = { bucket: "attention", sub: "your turn", lastActivityMs: (NOW - 59) * 1000 };
  const gone = (pid = process.pid): void => fs.rmSync(claude("sessions", `${pid}.json`)); // its process has ended
  const there = (over: Record<string, unknown>): void => peer([{ sid: SID, status: "idle" }], [panelRow(SID, over)]);
  /** A window with the session's tab in front and its list, refreshed once. */
  async function open(options: ListOptions = {}) {
    showTabs(TITLE, "notes");
    const w = windowList(options);
    await w.refresh();
    const seen = async () => (await w.refresh()).shown.map((v) => [v.sessionId, v.machine ?? v.runsOn, v.sub]);
    /** The first tab goes; `then`: what the window shows instead. */
    const close = (then: string[] = []): boolean => {
      const [tab] = editor.groups[0].tabs;
      showTabs(...then, "notes");
      return w.sessions.tabsClosed([tab]);
    };
    return { ...w, seen, close };
  }

  it("takes the row of a session on another Mac with it, while that Mac still lists it", async () => {
    write(SID);
    owner(SID);
    record(SID);
    there(YOURS);
    const w = await open();
    expect(await w.seen()).toEqual([[SID, "desk", "your turn"]]);
    expect(w.sessions.rows()[0].wakeAhead).toBe(false);
    expect(w.close()).toBe(true);
    expect(await w.seen()).toEqual([]); // its relay still runs
    gone();
    expect(await w.seen()).toEqual([]); // only the other Mac's row is left
    there({ ...YOURS, bucket: "working", sub: "working" }); // from before the close, brought late
    expect(await w.seen()).toEqual([]);
    there({ ...YOURS, lastActivityMs: Date.now() + 2000 });
    expect(await w.seen()).toEqual([[SID, "desk", "your turn"]]); // somebody wrote in it since
  });

  it("takes the row of one that is at work with it too, and leaves it out when its turn is over", async () => {
    write(SID, [USER]);
    owner(SID);
    record(SID, { status: "busy" });
    there({ lastActivityMs: NOW * 1000 });
    const w = await open();
    expect(await w.seen()).toEqual([[SID, "desk", "working"]]);
    const [row] = w.sessions.rows();
    expect(w.sessions.hidden(row)).toBe(false);
    w.close();
    expect(w.sessions.hidden(row)).toBe(true); // before any refresh
    gone();
    expect(await w.seen()).toEqual([]);
    there({ lastActivityMs: Date.now() + 1 });
    expect(await w.seen()).toEqual([]);
    there({ ...YOURS, lastActivityMs: Date.now() + 2 }); // the end of its answer
    expect(await w.seen()).toEqual([]);
    expect(await w.seen()).toEqual([]);
  });

  it("takes the row of a session of this Mac with it, before its process has ended, and tells the other Macs at once", async () => {
    write(SID);
    record(SID, { remote: undefined });
    const hook = (pid: number): void => put(claude("session-monitor", `${SID}.json`), { session_id: SID, provider: "claude", state: "idle", event: "Stop", ts: NOW - 58, cwd: "/work", transcript_path: transcript(SID), pid });
    hook(process.pid);
    peer([]);
    const w = await open({ over: { allowed: (id) => id === "sharedFiles" } });
    const told = (): string[] => JSON.parse(fs.readFileSync(claude("session-monitor", "panel", "rows.json"), "utf8")).rows.map((r: { sessionId: string }) => r.sessionId);
    await vi.waitFor(() => expect(told()).toEqual([SID]));
    expect(await w.seen()).toEqual([[SID, undefined, "your turn"]]);
    w.close();
    expect(await w.seen()).toEqual([]);
    await vi.waitFor(() => expect(told()).toEqual([])); // not after the usual 10 s
    await during("claude", async (pid) => {
      record(SID, { remote: undefined }, pid); // opened again, in any window
      hook(pid);
      expect(await w.seen()).toEqual([[SID, undefined, "your turn"]]);
    });
  });

  it.each([
    ["VS Code recorded for the session", () => [{ label: TITLE, sid: SID }, { label: "notes" }]],
    ["only its name tells of", () => undefined],
  ])("is no closed one when it moves to another group, a tab %s", async (_name, recorded) => {
    write(SID);
    owner(SID);
    record(SID);
    there(YOURS);
    const w = await open({ record: recorded });
    expect(w.close([TITLE])).toBe(true); // it left one group and stands in the other as a new tab
    expect(await w.seen()).toEqual([[SID, "desk", "your turn"]]);
  });

  it("comes back with a tab that is opened again under another name once VS Code has recorded it", async () => {
    write(SID);
    owner(SID);
    there(YOURS);
    let recorded = [{ label: TITLE, sid: SID }, { label: "notes" }];
    const w = await open({ record: () => recorded });
    w.close();
    expect(await w.seen()).toEqual([]);
    showTabs("Claude Code", "notes");
    expect(await w.seen()).toEqual([]);
    recorded = [{ label: "Claude Code", sid: SID }, { label: "notes" }];
    expect((await w.seen()).map(([sid]) => sid)).toEqual([SID]);
  });

  it("is nothing a reload or another tab brings about", async () => {
    write(SID);
    owner(SID);
    record(SID);
    there(YOURS);
    const w = await open();
    expect(w.sessions.tabsClosed([editor.groups[0].tabs[1], { label: TITLE } as never])).toBe(false);
    expect(await w.seen()).toHaveLength(1);
    expect(await (await open()).seen()).toHaveLength(1); // a new window's list knows of no close
  });

  it("is that of the new session after /clear", async () => {
    write(SID);
    write(OTHER);
    owner(OTHER);
    record(SID);
    let recorded = [{ label: TITLE, sid: SID }, { label: "notes" }];
    const w = await open({ sids: [SID, OTHER], record: () => recorded });
    record(OTHER);
    recorded = [{ label: TITLE, sid: OTHER }, { label: "notes" }];
    peer([], [panelRow(OTHER, YOURS)]);
    expect((await w.seen()).map(([sid]) => sid)).toEqual([OTHER]); // the tab stayed: nothing was closed
    w.close();
    gone();
    expect(await w.seen()).toEqual([]);
  });
});

it("an owner file that cannot be read may name another Mac", () => {
  expect(livesOn(SID)).toBeUndefined();
  owner(SID);
  expect(livesOn(SID)).toBe("main");
  owner(SID, { mac: "rack", here: true });
  expect(livesOn(SID)).toBeUndefined();
  for (const broken of ["", "{", "null", "[]"]) {
    owner(SID, broken);
    expect(livesOn(SID)).toBe("another Mac");
  }
  expect(livesOn("../../settings")).toBeUndefined();
});

const row = (over: Partial<SessionView> = {}): SessionView =>
  ({
    key: `claude:${SID}`, provider: "claude", sessionId: SID, title: TITLE, bucket: "attention", sub: "your turn", matchLabels: [TITLE],
    transcriptPath: transcript(SID), capabilities: defaultCapabilities("claude"), ...over,
  }) as SessionView;
const guest = (over: Partial<SessionView> = {}): SessionView => row({ runsOn: "desk", capabilities: defaultCapabilities("claude", { resume: false }), ...over });
const away = (over: Partial<SessionView> = {}): SessionView => row({ machine: "desk", machineId: "main", capabilities: defaultCapabilities("claude", { resume: false }), ...over });

/** `arrived`: the session's tab is in this window by now; `there`: the Mac whose list has the session. */
const opener = ({ arrived = () => false, there }: { arrived?: () => boolean; there?: string } = {}) =>
  sessionOpener(kernel, {
    terminals: new SessionTerminals(),
    tabSessions: new TabSessions<any>({ tabs: () => (arrived() ? [{ label: TITLE, sid: SID }] : undefined), mtimeMs: 1 }),
    held: () => new Map(),
    listedOn: () => there,
  });
/** Runs `test` while a process with that command line does. */
async function during(command: string, test: (pid: number) => unknown): Promise<void> {
  const p = spawn("/bin/sh", ["-c", "sleep 30; :", command]);
  try {
    await test(p.pid!);
  } finally {
    p.kill();
  }
}
const WRAPPER = "/x/bin/prompt-split /x/claude";
const HOLD = "/x/bin/remote-tab hold k";
const ASLEEP = claude("state", "prompt-split", "inject", "1.asleep");
const HOLDER = path.join(path.dirname(OWNERS_DIR), "holders", "k.lock");

/** A remote-tab that notes each call, then runs `body`; the calls so far. */
function tool(body = "exit 0"): () => string[] {
  put(REMOTE_TAB, `#!/bin/sh\necho "$@" >> "${HOME}/calls"\n${body}\n`);
  fs.chmodSync(REMOTE_TAB, 0o755);
  return () => (fs.existsSync(`${HOME}/calls`) ? fs.readFileSync(`${HOME}/calls`, "utf8").trim().split("\n") : []);
}

describe("a click on a row of another Mac", () => {
  it("has its tab opened here, once however often it is clicked meanwhile", async () => {
    const calls = tool("sleep 0.3");
    const o = opener();
    expect(await o.locate(away())).toEqual({ kind: "away" });
    await Promise.all([o.jumpToSession(away()), o.jumpToSession(away()), o.jumpToSession(away())]);
    expect(calls()).toEqual([`open ${SID} main --later`]);
    expect([editor.asked, editor.ran]).toEqual([[], []]);
  });

  it("comes when it is done while it is at work, or at once when the user says so", async () => {
    const calls = tool("[ $4 = --force ] || { echo 'remote-tab: it is working in the window there' >&2; exit 1; }");
    const o = opener();
    await o.jumpToSession(away());
    expect(editor.asked).toEqual([[expect.stringMatching(/is at work on desk and opens here by itself when that is over \(it is working in the window there\)/), "Open Now"]]);
    expect(calls()).toEqual([`open ${SID} main --later`]);
    editor.answer = "Open Now";
    await o.jumpToSession(away()); // a refused one can be tried again
    expect(calls().slice(1)).toEqual([`open ${SID} main --later`, `open ${SID} main --force`]);
    expect([editor.asked.length, editor.ran]).toEqual([2, []]);
  });

  it("says why when nothing brings it now, and offers another try", async () => {
    const calls = tool("echo 'remote-tab: desk gives no answer' >&2; exit 75");
    await opener().jumpToSession(away());
    expect(editor.asked).toEqual([[`"${TITLE}" was not opened here: desk gives no answer.`, "Try Again"]]);
    expect(calls()).toHaveLength(1);
  });

  it.each([
    ["without the tool", false, away()],
    ["for Codex", true, away({ provider: "codex" })],
    ["for a Mac without an id", true, away({ machineId: "" })],
    ["for a Mac id that reads as an option", true, away({ machineId: "--help" })],
    ["for a session id of another form", true, away({ sessionId: "$(id)" })],
  ])("%s it only offers the other window", async (_name, installed, v) => {
    if (installed) tool();
    await opener().jumpToSession(v);
    expect(editor.asked).toEqual([[`"${TITLE}" runs on desk, in the VS Code window of that Mac.`, "Switch Window"]]);
    expect(fs.existsSync(`${HOME}/calls`)).toBe(false);
  });

  it("starts nothing else for the session while it is on its way", async () => {
    tool("sleep 0.3");
    const o = opener();
    const moved = o.jumpToSession(away());
    await vi.waitFor(() => expect(fs.existsSync(`${HOME}/calls`)).toBe(true));
    await o.jumpToSession(row()); // its copy is listed here before the owner file is
    expect(o.resumeInTerminal(row())).toContain("is still open");
    await moved;
    expect([editor.ran, editor.terminals]).toEqual([[], 0]);
  });

  it("starts nothing in another window either, which knows of it only by the running tool", async () => {
    const calls = tool("sleep 1");
    const moved = opener().jumpToSession(away());
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    const other = opener();
    expect(other.resumeInTerminal(row())).toContain("is still open");
    await other.jumpToSession(row({ title: "Another name" })); // listed there as closed
    await other.jumpToSession(away());
    expect([editor.ran, editor.terminals, calls().length]).toEqual([[], 0, 1]);
    await moved;
    expect(other.resumeInTerminal(row())).toBeUndefined();
  });

  it("shows the tab once it is there, also while the tool still runs", async () => {
    const calls = tool("sleep 0.6");
    let there = false;
    const o = opener({ arrived: () => there });
    const moved = o.jumpToSession(away());
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    showTabs("another", TITLE);
    there = true;
    await o.jumpToSession(away()); // a tab from before the move: its next message would start the session on this Mac
    expect(editor.ran).toEqual([]);
    owner(SID);
    await o.jumpToSession(away());
    expect(editor.ran.at(-1)).toEqual(["workbench.action.openEditorAtIndex", 1]);
    await moved;
    expect(calls()).toHaveLength(1);
  });

  it("is not cut off for what the tool prints", async () => {
    tool(`head -c 3000000 /dev/zero | tr '\\0' 'x' >&2; echo done > "${HOME}/end"`);
    expect(await openFromMac(SID, "main")).toBeUndefined();
    expect(fs.existsSync(`${HOME}/end`)).toBe(true);
  });

  it("draws no link from what another Mac says", async () => {
    tool("printf 'remote-tab: [see](command:workbench.action.quit)\\n' >&2; exit 1");
    expect((await openFromMac(SID, "main"))?.why).toBe("[see] (command:workbench.action.quit)");
    await opener().jumpToSession(away({ title: "[a](command:b)" }));
    expect(editor.asked[0][0]).not.toContain("](");
  });
});

describe("a session of another Mac never gets a second process", () => {
  it("no terminal resumes it, also when the row is older than its move", () => {
    const o = opener();
    o.resumeInTerminal(guest());
    owner(SID);
    o.resumeInTerminal(row());
    expect(editor.terminals).toBe(0);
    expect(editor.warned).toEqual([expect.stringContaining("runs on desk"), expect.stringContaining("runs on main")]);
    owner(SID, { mac: "rack", here: true });
    o.resumeInTerminal(row());
    expect(editor.terminals).toBe(1);
  });

  it("no terminal resumes one that something on this Mac still has open", async () => {
    const o = opener();
    owner(SID, { mac: "rack", here: true });
    const refused = (file: string, doc: object): void => {
      put(file, doc);
      expect(o.resumeInTerminal(row())).toContain("is still open");
      fs.rmSync(file);
    };
    refused(claude("sessions", `${process.pid}.json`), { pid: process.pid, sessionId: SID });
    await during(WRAPPER, (pid) => refused(ASLEEP, { wrapper_pid: pid, session_id: SID }));
    await during(HOLD, (pid) => refused(HOLDER, { pid, sid: SID }));
    expect(o.resumeInTerminal(row({ pid: process.pid }))).toContain("is still open"); // the process its hook recorded
    put(ASLEEP, { wrapper_pid: 999_999, session_id: SID }); // that tab was closed
    put(HOLDER, "{");
    expect(o.resumeInTerminal(row())).toBeUndefined();
    expect(editor.terminals).toBe(1);
  });

  it("a marker whose pid went to another process locks nobody out", async () => {
    put(ASLEEP, { wrapper_pid: process.pid, session_id: SID });
    put(HOLDER, { pid: process.pid, sid: SID });
    expect(await opener().locate(row())).toEqual({ kind: "closed" });
    expect(opener().resumeInTerminal(row())).toBeUndefined();
  });

  it("no terminal resumes the copy of one that another Mac lists as open", async () => {
    const o = opener({ there: "desk" });
    expect(o.resumeInTerminal(row())).toContain("runs on desk");
    expect(editor.terminals).toBe(0);
    expect(o.resumeInTerminal(row(), { moved: true })).toBeUndefined(); // its process here was just stopped for this
    owner(SID, { mac: "rack", here: true }); // one of the two Macs does not know yet that the other took it over: which one cannot be told here
    expect(opener({ there: "desk" }).resumeInTerminal(row())).toContain("runs on desk");
    expect(await opener({ there: "desk" }).locate(row())).toEqual({ kind: "closed" }); // its tab opens, that start asks for the owner
  });

  it.each([
    ["asleep in another window", "asleep until its next message", ["Switch Window", "Open Transcript", "Copy ID"], WRAPPER, (pid: number) => put(ASLEEP, { wrapper_pid: pid, session_id: SID })],
    [
      "served for a tab on another Mac", "in the window of another Mac", ["Open Transcript", "Copy ID"], HOLD,
      (pid: number) => (record(SID, { remote: undefined }), put(HOLDER, { pid, cli: process.pid, sid: SID })), // its CLI is this test's process: a stop would end the test
    ],
  ])("a click on one that is %s opens no second tab and stops nothing", (_name, said, buttons, command, hold) =>
    during(command, async (pid) => {
      hold(pid);
      editor.answer = "Open Here";
      expect(await opener().locate(row({ title: "Another name" }))).toEqual({ kind: "elsewhere" });
      await opener().jumpToSession(row());
      expect(editor.asked).toEqual([[expect.stringContaining(said), ...buttons]]);
      expect([editor.ran, editor.warned]).toEqual([[], []]);
    }));

  it("the row of one served for a tab on another Mac names that Mac", () =>
    during(HOLD, async (pid) => {
      const start = (key: string, seat: string): string => `${JSON.stringify({ action: "start", key, seat })}\n`;
      write(SID);
      record(SID, { remote: undefined });
      put(HOLDER, { pid, cli: process.pid, sid: SID });
      put(REMOTE_TAB_LOG, `${start("k", "old")}${start("k", "main")}cut off\n${start("k2", "old")}`);
      peer([]);
      const [served] = (await list()).rows;
      expect(served.tabOn).toBe("desk");
      expect(served.tooltip).toContain("tab: in a window of desk");
      editor.answer = undefined;
      await opener().jumpToSession(served);
      expect(editor.asked).toEqual([[expect.stringContaining("its tab in the window of desk."), "Open Transcript", "Copy ID"]]);
      const [busy] = (await list([SID], 0, ["main", "a server that is no Mac of his"])).rows;
      expect(busy.worksOn).toEqual(["desk"]);
      expect(busy.tooltip).toContain("a command of it works on: desk");
      put(REMOTE_TAB_LOG, "");
      expect((await list()).rows[0].tabOn).toBe("another Mac"); // the log lost the line
      put(HOLDER, { pid: process.pid, cli: process.pid, sid: SID }); // the holder was killed, its pid went to another process
      expect((await list()).rows[0].tabOn).toBeUndefined();
    }));

  it("the relay's process is never taken for Claude's by a kill", async () => {
    const relay = spawn("/bin/sh", ["-c", "sleep 30; :", "/x/bin/remote-tab front /x/anthropic.claude-code-1/resources/native-binary/claude --resume"]);
    try {
      const killable = row({ capabilities: defaultCapabilities("claude", { kill: true }) });
      expect(await new SessionTerminals().verifyKillTarget(killable, relay.pid)).toBe(false);
    } finally {
      relay.kill();
    }
  });

  it("a click on one whose tab is in another window ends nothing there", async () => {
    record(SID); // of this test's process: a stop would end the test
    editor.answer = "Open Here";
    await opener().jumpToSession(guest());
    expect(editor.asked).toEqual([[`Session "${TITLE}" runs on desk and has its tab in another window of this computer.`, "Switch Window", "Open Transcript", "Copy ID"]]);
    expect(editor.ran).toEqual([]);
    const live = readLiveSessions();
    expect(whereabouts(SID, live, false)).toEqual({ kind: "remote", mac: "main" });
    // It went to the other Mac between the question and the stop.
    const seen = [whereabouts(SID, [{ ...live[0], remote: undefined }], false), whereabouts(SID, live, false)];
    const stop = vi.fn();
    expect(await moveHere({ locate: () => seen.shift()!, isClaude: async () => true, stop, alive: () => true, open: async () => {}, sleep: async () => {} })).toBe("it runs on another Mac");
    expect(stop).not.toHaveBeenCalled();
  });

  it("a click finds its tab in this window by the relay's process, and opens a tab for one without", async () => {
    const relay = spawn("sleep", ["30"]);
    try {
      record(SID, {}, relay.pid);
      expect(await opener().locate(guest())).toEqual({ kind: "process" });
    } finally {
      relay.kill();
    }
    fs.rmSync(claude("sessions"), { recursive: true });
    await opener().jumpToSession(guest());
    expect(editor.ran.at(-1)?.slice(0, 2)).toEqual(["claude-vscode.editor.open", SID]);
    await opener().jumpToSession(guest({ transcriptPath: "/p/-other/x.jsonl" }));
    expect(editor.asked.at(-1)).toEqual([expect.stringContaining("has no open tab"), "Open Transcript", "Copy ID"]);
  });

  it("the phone cannot resume it nor put it into the auto-resume", async () => {
    const untouched = vi.fn();
    const deps = { rows: () => [guest({ bucket: "limited", sub: "session limit" })], resumeInBackground: untouched, autoResume: { set: untouched, sweepAt: () => 0 } };
    const run = remoteCommands(kernel, deps as never, {} as never, { sendToSessionTerminal: untouched, typeIntoSession: untouched } as never);
    const send = (cmd: object) => run({ sessionId: SID, ...cmd } as never, new AbortController().signal, Date.now() + 60_000);
    expect(await send({ type: "resume" })).toEqual({ ok: false, message: "the session runs on desk" });
    expect(await send({ type: "autoResume", enabled: true })).toMatchObject({ ok: false, message: expect.stringContaining("runs on desk") });
    expect(untouched).not.toHaveBeenCalled();
  });

  it("the phone hears why a resume was refused at the last moment", async () => {
    const o = opener();
    owner(SID);
    const deps = { rows: () => [row()], claudeBinary: async () => "/bin/claude", resumeInBackground: (v: SessionView) => o.resumeInTerminal(v, { show: false }) };
    const run = remoteCommands(kernel, deps as never, {} as never, { sendToSessionTerminal: async () => ({ ok: false, skip: true }) } as never);
    const said = await run({ sessionId: SID, type: "resume" } as never, new AbortController().signal, Date.now() + 60_000);
    expect(said).toMatchObject({ ok: false, message: expect.stringContaining("runs on main") });
    expect(editor.terminals).toBe(0);
  });

  it("its limit is left to its own Mac: no resume prompt, no tab wake", () => {
    const limited = { bucket: "limited", sub: "session limit" } as const;
    expect(limitedToResume([row(limited), guest(limited)], {}, true).map((v) => v.runsOn)).toEqual([undefined]);
    write(SID, [USER, LIMIT]);
    expect(nodeProbes().limitStop(SID)).toMatchObject({ apiError: true, status: 429 });
    owner(SID);
    expect(nodeProbes().limitStop(SID)).toBeUndefined();
  });
});

it("the tokens of a copy are not this Mac's", async () => {
  write(SID);
  write(OTHER, [USER, { ...DONE, requestId: "r2", message: { ...DONE.message, id: "m2" } }]);
  owner(SID);
  const scans = transcriptScans(kernel);
  await scans.run({ now: Date.now() / 1000 + 70, clock: new BusyClock(), disposed: () => false } as never); // the first token scan waits a minute
  expect(Object.keys(scans.tokens()?.bySession5h ?? {})).toEqual([OTHER]);
  const burn = new BurnTracker({ projectsDir: claude("projects") });
  await burn.refresh();
  expect([burn.cwdOf(SID), burn.cwdOf(OTHER)]).toEqual([undefined, "/work"]);
});
