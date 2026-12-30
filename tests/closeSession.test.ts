import * as fs from "fs";
import * as path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => {
  class TabInputWebview {
    constructor(readonly viewType: string) {}
  }
  return { TabInputWebview, tabs: [] as any[], stays: false };
});
vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => `${real.tmpdir()}/csm-close-session-test-home-${process.pid}` };
});
vi.mock("vscode", () => ({
  TabInputWebview: editor.TabInputWebview,
  window: {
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
import { CLOSE_DIR } from "../src/remoteTabs";

const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TITLE = "WEBSHOP s2 - checkout";
const put = (file: string, doc: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
};
const request = (sid = SID): string => path.join(CLOSE_DIR, `${sid}.json`);
/** What remote-tab writes. */
const ask = (over: object = {}, sid = SID): void => put(request(sid), { sid, ts: Date.now() / 1000, ...over });
const live = (sid: string, status: string): void => put(path.join(HOME, ".claude", "sessions", `${process.pid}.json`), { pid: process.pid, sessionId: sid, status });
const open = (): string[] => editor.tabs.map((t) => t.label);

/** A window with two tabs of one name, one of each session, the first in front; `settled`: VS Code wrote its record while the window was watched. */
function build({ settled = true } = {}) {
  editor.tabs = [TITLE, TITLE, "notes"].map((label) => ({ label, input: new editor.TabInputWebview("mainThreadWebview-claudeVSCodePanel") }));
  const record = (): RecordedTab[] => [{ label: TITLE, sid: SID }, { label: TITLE, sid: OTHER }, { label: "notes" }];
  let recorded = record();
  const tabSessions = new TabSessions<any>({ tabs: () => recorded, mtimeMs: Infinity });
  const lines: string[] = [];
  const closer = sessionCloser({ log: (line: string) => void lines.push(line) } as unknown as Kernel, { tabSessions });
  const settle = (): void => {
    tabSessions.of(editor.tabs.map((tab) => ({ tab, label: tab.label })));
    recorded = record();
  };
  if (settled) settle();
  return { closer, lines, settle, refresh: async () => closer.refresh!({}) };
}

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  editor.stays = false;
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
    expect(w.lines).toEqual(["close asked by remote-tab 11111111: closed"]);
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

  it.each([
    ["older than a minute", { ts: Date.now() / 1000 - 61 }],
    ["from a clock that was wrong", { ts: Date.now() / 1000 + 3600 }],
    ["about another session than its name says", { sid: OTHER }],
    ["without a time", { ts: undefined }],
  ])("%s closes nothing and is removed", async (_name, over) => {
    const w = build();
    ask(over);
    await w.refresh();
    expect([open().length, fs.existsSync(request())]).toEqual([3, false]);
  });

  it("reads no other file of the folder", async () => {
    const w = build();
    for (const name of [`${SID}.77.tmp`, "x.json", `..${SID}.json`]) put(path.join(CLOSE_DIR, name), { sid: SID, ts: Date.now() / 1000 });
    put(request(), "{");
    await w.refresh();
    expect([open().length, fs.readdirSync(CLOSE_DIR).length]).toEqual([3, 3]); // the damaged one is gone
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

  it("is tried again when the tab stayed open", async () => {
    const w = build();
    editor.stays = true;
    ask();
    await w.refresh();
    expect(fs.existsSync(request())).toBe(true);
    editor.stays = false;
    await Promise.all([w.refresh(), w.refresh()]);
    expect([open().length, w.lines.length]).toEqual([2, 1]);
  });
});
