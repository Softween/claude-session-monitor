import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => {
  class TabInputWebview {
    constructor(readonly viewType: string) {}
  }
  return { TabInputWebview, tabs: [] as any[], stays: false, breaks: false, asked: [] as unknown[][], answers: [] as (string | undefined)[] };
});
vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => `${real.tmpdir()}/csm-close-session-test-home-${process.pid}` };
});
vi.mock("vscode", () => ({
  TabInputWebview: editor.TabInputWebview,
  ProgressLocation: { Window: 10 },
  window: {
    showWarningMessage: async (...args: unknown[]) => (editor.asked.push(args), editor.answers.shift()),
    showInformationMessage: async () => undefined,
    withProgress: async (_options: unknown, task: () => unknown) => {
      if (editor.breaks) throw new Error("no progress");
      return task();
    },
    tabGroups: {
      get all() {
        return [{ viewColumn: 1, isActive: true, activeTab: editor.tabs[0], tabs: editor.tabs }];
      },
      close: async (tabs: unknown[]) => {
        if (editor.stays) return false;
        editor.tabs = editor.tabs.filter((t) => !tabs.includes(t));
        return true;
      },
    },
  },
}));

import { HOME } from "../src/core";
import { TabSessions, type RecordedTab } from "../src/editorRecord";
import { sessionCloser } from "../src/features/closeSession";
import type { Kernel } from "../src/kernel/features";
import { sessionCommands, type SessionCommandDeps } from "../src/features/sessionCommands";
import type { SessionView } from "../src/providers/types";
import { CLOSE_DIR, OWNERS_DIR, REMOTE_TAB } from "../src/remoteTabs";

const SID = "44444444-4444-4444-8444-444444444444"; // no other test file has it: onItsWay() looks at every process of the computer
const OTHER = "55555555-5555-4555-8555-555555555555";
const TITLE = "WEBSHOP s2 - checkout";
const put = (file: string, doc: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
};
const request = (sid = SID): string => path.join(CLOSE_DIR, `${sid}.json`);
/** What the relay of the tab last heard of the CLI on m3. */
const heard = (over: object = {}): void => put(path.join(OWNERS_DIR, `${SID}.json`), { mac: "m3", here: false, epoch: 1, at: Date.now() / 1000 - 25, idle: true, ...over });
/** What remote-tab writes. */
const ask = (over: object = {}, sid = SID): void => put(request(sid), { sid, ts: Date.now() / 1000, ...over });
const live = (sid: string, status: string, over: object = {}): void => put(path.join(HOME, ".claude", "sessions", `${process.pid}.json`), { pid: process.pid, sessionId: sid, status, statusUpdatedAt: Date.now() - 40_000, ...over });
const open = (): string[] => editor.tabs.map((t) => t.label);

const tab = (label: string) => ({ label, input: new editor.TabInputWebview("mainThreadWebview-claudeVSCodePanel") });

/** A window with two tabs of one name, one of each session, the first in front, open for a minute; `settled`: VS Code wrote its record while the window was watched. */
function build({ settled = true } = {}) {
  editor.tabs = [TITLE, TITLE, "notes"].map(tab);
  const record = (): RecordedTab[] => [{ label: TITLE, sid: SID }, { label: TITLE, sid: OTHER }, { label: "notes" }];
  let recorded = record();
  let ms = Date.now() - 60_000;
  const tabSessions = new TabSessions<any>({ tabs: () => recorded, mtimeMs: Infinity }, () => ms);
  const lines: string[] = [];
  const dismissed: string[] = [];
  const dismissals = { dismiss: async (keys: readonly string[]) => void dismissed.push(...keys) };
  const refresh = async (): Promise<void> => closer.refresh!({});
  const row: string[] = []; // what happened to the row, with the number of open tabs then
  const hide = (_v: SessionView, gone: boolean): void => void row.push(`${gone ? "gone" : "back"} ${editor.tabs.length}`);
  const closer = sessionCloser({ log: (line: string) => void lines.push(line) } as unknown as Kernel, { tabSessions, dismissals, refresh, hide });
  const look = (): unknown => tabSessions.of(editor.tabs.map((t) => ({ tab: t, label: t.label })));
  /** VS Code writes its record while the window is watched. */
  const settle = (written = record()): void => {
    look();
    recorded = written;
    look();
  };
  if (settled) settle();
  ms = Date.now();
  return { closer, lines, dismissed, settle, refresh, row };
}

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  Object.assign(editor, { stays: false, breaks: false, asked: [], answers: [] });
});
afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }));

describe("a request of remote-tab", () => {
  it("closes exactly the tab that holds the session, also the one in front, and is done with", async () => {
    const w = build();
    const [, other, notes] = editor.tabs;
    ask();
    await w.refresh();
    expect(editor.tabs).toEqual([other, notes]);
    expect(fs.readdirSync(CLOSE_DIR)).toEqual([]);
    expect(w.lines).toEqual(["close asked by remote-tab 44444444: closed"]);
  });

  it("is left to the window that has the tab", async () => {
    const w = build();
    const sid = "33333333-3333-4333-8333-333333333333";
    ask({}, sid);
    await w.refresh();
    expect([open().length, fs.existsSync(request(sid)), w.lines]).toEqual([3, true, []]);
  });

  it("waits while VS Code has not recorded which tab is whose", async () => {
    const w = build({ settled: false });
    ask();
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, true]);
    w.settle();
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([2, false]);
  });

  it("does not close the tab that went on with a new conversation, while the record still names the old one and after", async () => {
    const w = build();
    editor.tabs[0].label = "Claude Code"; // /clear
    ask();
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, true]);
    w.settle([{ label: "Claude Code", sid: "66666666-6666-4666-8666-666666666666" }, { label: TITLE, sid: OTHER }, { label: "notes" }]);
    await w.refresh();
    expect([open().length, w.lines]).toEqual([3, []]);
  });

  it("closes one that only got another name, once VS Code has recorded that", async () => {
    const w = build();
    editor.tabs[0].label = "checkout, renamed";
    ask({ ts: Date.now() / 1000 - 50 });
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, true]);
    w.settle([{ label: "checkout, renamed", sid: SID }, { label: TITLE, sid: OTHER }, { label: "notes" }]);
    await w.refresh();
    expect([open(), fs.existsSync(request())]).toEqual([[TITLE, "notes"], false]);
  });

  it("never closes a tab that was opened again after it was written", async () => {
    const w = build();
    ask({ ts: Date.now() / 1000 - 30 });
    editor.tabs = [tab(TITLE), ...editor.tabs.slice(1)];
    await w.refresh();
    w.settle();
    await w.refresh();
    expect([open().length, w.lines]).toEqual([3, []]);
    ask({ ts: Date.now() / 1000 + 1 }); // the next request means it
    await w.refresh();
    expect(open()).toHaveLength(2);
  });

  it.each([
    ["older than two minutes", { ts: Date.now() / 1000 - 121 }],
    ["from the future", { ts: Date.now() / 1000 + 30 }],
    ["about another session than its name says", { sid: OTHER }],
    ["without a time", { ts: undefined }],
  ])("%s closes nothing and is removed", async (_name, over) => {
    const w = build();
    ask(over);
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, false]);
  });

  it("clears away what is not in order and leaves one that is being written", async () => {
    const w = build();
    for (const [name, sid] of [[`${SID}.77.tmp`, SID], ["x.json", "x"], [`..${SID}.json`, SID]]) put(path.join(CLOSE_DIR, name), { sid, ts: Date.now() / 1000 });
    put(request(), "{");
    await w.refresh();
    expect([open().length, fs.readdirSync(CLOSE_DIR)]).toEqual([3, [`${SID}.77.tmp`]]);
  });

  it("keeps the tab of a session that works again, unless it is forced", async () => {
    const w = build();
    live(SID, "busy");
    ask();
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, false]); // nor is it closed once that turn is over
    ask({ force: true });
    await w.refresh();
    expect(open()).toHaveLength(2);
  });

  it("does not count the CLI that runs here for the session's new tab on another Mac", async () => {
    const w = build();
    const p = spawn("/bin/sh", ["-c", "sleep 30; :", "/x/bin/remote-tab hold k"]);
    try {
      put(path.join(path.dirname(CLOSE_DIR), "holders", "k.lock"), { pid: p.pid, cli: process.pid, sid: SID });
      live(SID, "busy");
      ask();
      await w.refresh();
      expect([open().length, w.lines]).toEqual([2, ["close asked by remote-tab 44444444: closed"]]);
    } finally {
      p.kill();
    }
  });

  it("is gone before the tab is, and says so when that stayed open", async () => {
    const w = build();
    editor.stays = true;
    ask();
    await Promise.all([w.refresh(), w.refresh()]);
    expect([open().length, fs.existsSync(request()), w.lines]).toEqual([3, false, ["close asked by remote-tab 44444444: the tab stayed open"]]);
  });
});

describe("the close button of a row of another Mac", () => {
  const NAME = `"${TITLE}"`;
  const away = (over: Partial<SessionView> = {}): SessionView =>
    ({ key: `claude:${SID}`, provider: "claude", sessionId: SID, title: TITLE, bucket: "attention", machine: "m3", machineId: "m3", ...over }) as SessionView;
  const guest = (over: Partial<SessionView> = {}): SessionView => away({ machine: undefined, runsOn: "m3", ...over }); // its tab is on this Mac
  /** A remote-tab that notes each call, then runs `body`; the calls so far. */
  function tool(body = "exit 0"): () => string[] {
    put(REMOTE_TAB, `#!/bin/sh\necho "$@" >> "${HOME}/calls"\n${body}\n`);
    fs.chmodSync(REMOTE_TAB, 0o755);
    return () => (fs.existsSync(`${HOME}/calls`) ? fs.readFileSync(`${HOME}/calls`, "utf8").trim().split("\n") : []);
  }

  it("has an idle one closed over there without a question, once however often it is clicked", async () => {
    const calls = tool("sleep 0.2");
    const w = build();
    await Promise.all([w.closer.closeAway(away()), w.closer.closeAway(away())]);
    expect(calls()).toEqual([`close ${SID} m3`]);
    expect([editor.asked, w.dismissed, w.lines, open().length]).toEqual([[], [`claude:${SID}`], ["close on m3 44444444: closed"], 3]);
  });

  it("asks that Mac first also about one that works: it names all that would be lost", async () => {
    const calls = tool("[ \"$4\" ] || { echo 'remote-tab: it works; an unsent message' >&2; exit 1; }");
    const w = build();
    editor.answers = ["Close Anyway"];
    await w.closer.closeAway(away({ bucket: "working" }));
    expect(editor.asked).toEqual([[`${NAME} was not closed on m3: it works; an unsent message.`, "Close Anyway"]]);
    expect([calls(), w.dismissed]).toEqual([[`close ${SID} m3`, `close ${SID} m3 --force`], [`claude:${SID}`]]);
  });

  it("asks again what would be lost when the answer comes late", async () => {
    const calls = tool("[ \"$4\" ] || { echo 'remote-tab: a draft' >&2; exit 1; }");
    const w = build();
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + (editor.asked.length ? 30_000 : 0));
    editor.answers = ["Close Anyway"];
    await w.closer.closeAway(away());
    clock.mockRestore();
    expect([calls(), editor.asked.length, w.dismissed]).toEqual([[`close ${SID} m3`, `close ${SID} m3`], 2, []]);
  });

  it("shows a long list of reasons to its end", async () => {
    const why = Array.from({ length: 8 }, (_, i) => `reason ${i}, which takes its room in the line`).join("; ");
    tool(`echo 'remote-tab: ${why}' >&2; exit 1`);
    await build().closer.closeAway(away());
    expect(editor.asked).toEqual([[`${NAME} was not closed on m3: ${why}.`, "Close Anyway"]]);
  });

  it("says why that Mac refused and closes it anyway only when told to", async () => {
    const calls = tool("[ \"$4\" ] || { echo 'remote-tab: m3 said no: an unsent message' >&2; exit 1; }");
    const w = build();
    await w.closer.closeAway(away());
    expect(editor.asked).toEqual([[`${NAME} was not closed on m3: m3 said no: an unsent message.`, "Close Anyway"]]);
    expect([w.dismissed, w.lines]).toEqual([[], ["close on m3 44444444: m3 said no: an unsent message"]]);
    editor.answers = ["Close Anyway"];
    await w.closer.closeAway(away());
    expect([calls().at(-1), w.dismissed]).toEqual([`close ${SID} m3 --force`, [`claude:${SID}`]]);
  });

  it.each([
    ["a Mac that gave no answer", "echo 'remote-tab: m3 is silent' >&2; exit 75", away(), "m3 is silent"],
    ["a tool that broke", "echo 'remote-tab: usage' >&2; exit 2", away(), "usage"],
    ["a tool that was killed", "kill -9 $$", away(), "remote-tab failed"],
    ["one whose Mac is not known", "exit 0", guest({ runsOn: "another Mac", machineId: "another Mac" }), "it is not known which Mac that is"],
    ["a session id of another form", "exit 0", away({ sessionId: "$(id)" }), "it is not known which Mac that is"],
  ])("offers no force for %s", async (_name, body, v, why) => {
    tool(body);
    const w = build();
    await w.closer.closeAway(v);
    expect(editor.asked).toEqual([[`${NAME} was not closed on ${v.machine ?? v.runsOn}: ${why}.`]]);
    expect(w.dismissed).toEqual([]);
  });

  it("takes the row away before that Mac has answered, and brings it back when it says no", async () => {
    tool("sleep 0.3; echo 'remote-tab: an unsent message' >&2; exit 1");
    const w = build();
    const over = w.closer.closeAway(away());
    expect(w.row).toEqual(["gone 3"]); // in the same moment
    await over;
    expect(w.row).toEqual(["gone 3", "back 3"]);
    tool("sleep 0.1");
    await w.closer.closeAway(away());
    expect(w.row.slice(2)).toEqual(["gone 3"]);
  });

  it("closes the tab of an idle one in this window at once: its CLI ends with it, nobody is asked", async () => {
    const calls = tool("sleep 5; exit 1");
    const w = build();
    live(SID, "idle", { remote: "m3" });
    heard();
    await w.closer.closeAway(guest({ wakeAhead: false }));
    expect([open().length, calls(), w.row, w.dismissed, editor.asked]).toEqual([2, [], ["gone 3"], [`claude:${SID}`], []]);
  });

  it.each([
    ["an unsent message", {}, "idle", [{ label: TITLE, sid: SID, draft: true }, { label: TITLE, sid: OTHER }, { label: "notes" }]],
    ["work under way", { bucket: "working" as const }, "idle", undefined],
    ["work that began a moment ago", {}, "busy", undefined],
    ["a question that waits", { sub: "waiting for you" }, "idle", undefined],
    ["work it said it waits for", { closingTiming: { dueMs: Date.now() + 60_000, overdue: false } }, "idle", undefined],
    ["a wake-up ahead", { wakeAhead: true }, "idle", undefined],
    ["wake-ups nobody knows of", { wakeAhead: undefined }, "idle", undefined],
    ["no process that relays it", {}, undefined, undefined],
  ])("asks that Mac first about a tab of this window with %s", async (_name, over: Partial<SessionView>, status, recorded) => {
    const calls = tool("echo 'remote-tab: no' >&2; exit 1");
    const w = build();
    if (status) live(SID, status, { remote: "m3" });
    heard();
    if (recorded) w.settle(recorded as RecordedTab[]);
    await w.closer.closeAway(guest({ wakeAhead: false, ...over }));
    expect([open().length, calls(), w.row]).toEqual([3, [`close ${SID} m3`], ["gone 3", "back 3"]]);
  });

  it.each([
    ["with work behind it", { idle: false }],
    ["whose user was told that it may go on", { idle: "told" }],
    ["not heard of for a minute", { at: Date.now() / 1000 - 90 }],
    ["that lives on another Mac by now", { mac: "main" }],
  ])("asks that Mac first about an idle one %s", async (_name, over) => {
    const calls = tool("echo 'remote-tab: no' >&2; exit 1");
    const w = build();
    live(SID, "idle", { remote: "m3" });
    heard(over);
    await w.closer.closeAway(guest({ wakeAhead: false }));
    expect([open().length, calls()]).toEqual([3, [`close ${SID} m3`]]);
  });

  it("asks that Mac first about one whose turn has just ended: a wake-up it set is not known here yet", async () => {
    const calls = tool("echo 'remote-tab: no' >&2; exit 1");
    const w = build();
    live(SID, "idle", { remote: "m3", statusUpdatedAt: Date.now() - 5000 });
    heard();
    await w.closer.closeAway(guest({ wakeAhead: false }));
    expect([open().length, calls()]).toEqual([3, [`close ${SID} m3`]]);
  });

  it("does not close the tab that went on with a new conversation, which the record does not tell yet", async () => {
    const calls = tool("echo 'remote-tab: no' >&2; exit 1");
    const w = build();
    live(SID, "idle", { remote: "m3" });
    heard();
    editor.tabs[0].label = "Claude Code"; // /clear, and the session was opened again in another tab
    await w.closer.closeAway(guest({ wakeAhead: false }));
    expect([open().length, calls()]).toEqual([3, [`close ${SID} m3`]]);
  });

  it("brings the row back when asking broke", async () => {
    tool();
    const w = build();
    editor.breaks = true;
    await w.closer.closeAway(away());
    expect([w.row, editor.asked]).toEqual([["gone 3", "back 3"], [[`${NAME} was not closed on m3: Error: no progress.`]]]);
  });

  it("closes a tab of this window at remote-tab's request when that Mac was asked first", async () => {
    const calls = tool(`mkdir -p "${CLOSE_DIR}"; echo "{\\"sid\\": \\"${SID}\\", \\"ts\\": $(date +%s)}" > "${request()}"`);
    const w = build();
    live(SID, "idle", { remote: "m3" });
    await w.closer.closeAway(guest({ sub: "waiting for you" }));
    await vi.waitFor(() => expect(open()).toHaveLength(2));
    expect([calls(), w.dismissed, w.lines]).toEqual([[`close ${SID} m3`], [`claude:${SID}`], ["close on m3 44444444: closed", "close asked by remote-tab 44444444: closed"]]);
  });

  it("does nothing for a session of this Mac", async () => {
    const calls = tool();
    await build().closer.closeAway(away({ machine: undefined }));
    expect([calls(), editor.asked]).toEqual([[], []]);
  });
});

it("Kill process closes the tab of the session too, one that was not killed keeps it", async () => {
  const w = build();
  const p = spawn("sleep", ["30"]);
  const row = { key: `claude:${SID}`, provider: "claude", sessionId: SID, title: TITLE, pid: p.pid, capabilities: { kill: true } } as unknown as SessionView;
  let verified = false;
  const deps = { rows: () => [row], terminals: { verifyKillTarget: async () => verified }, closeTab: w.closer.closeTab, refresh: () => {} } as unknown as SessionCommandDeps;
  const kill = sessionCommands(deps)["claudeSessionMonitor.killProcess"] as (v: SessionView) => Promise<void>;
  editor.answers = ["Kill"];
  await kill(row);
  expect(open()).toHaveLength(3);
  expect(editor.asked[0]).toEqual([`Send SIGTERM to "${TITLE}" (pid ${p.pid}) and close its tab?`, { modal: true }, "Kill"]);
  verified = true;
  const ended = new Promise((resolve) => p.on("exit", (_code, signal) => resolve(signal)));
  editor.answers = ["Kill"];
  await kill(row);
  expect(await ended).toBe("SIGTERM");
  expect(open()).toHaveLength(2);
  await kill(Object.assign(row, { provider: "codex" })); // it has no tab
  expect(editor.asked.at(-1)![0]).toBe(`Send SIGTERM to "${TITLE}" (pid ${p.pid})?`);
});
