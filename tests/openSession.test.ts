import { beforeEach, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => {
  class TabInputWebview {
    constructor(readonly viewType: string) {}
  }
  return { TabInputWebview, groups: [] as any[], ran: [] as unknown[][] };
});
vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-open-session-test-home" }; // never created
});
vi.mock("vscode", () => ({
  TabInputWebview: editor.TabInputWebview,
  commands: { executeCommand: async (...args: unknown[]) => void editor.ran.push(args) },
  workspace: { workspaceFolders: [{ uri: { fsPath: "/work" } }] },
  window: {
    terminals: [],
    onDidCloseTerminal: () => ({ dispose() {} }),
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

import { TabSessions } from "../src/editorRecord";
import { sessionOpener } from "../src/features/openSession";
import type { SessionView } from "../src/providers/types";
import { SessionTerminals } from "../src/kernel/sessionTerminals";
import { checkRows } from "../src/rowCheck";
import window from "./fixtures/window.json";

const row = (sessionId: string, title: string, over: Partial<SessionView> = {}): SessionView =>
  ({ provider: "claude", sessionId, title, bucket: "attention", matchLabels: [title], transcriptPath: `/p/-work/${sessionId}.jsonl`, ...over }) as SessionView;

/** One group with `labels` as Claude Code tabs, and what VS Code recorded of them. */
function open(labels: string[], record?: { label: string; sid?: string }[]) {
  const tabs = labels.map((label) => ({ label, input: new editor.TabInputWebview("mainThreadWebview-claudeVSCodePanel") }));
  editor.groups = [{ viewColumn: 1, isActive: true, activeTab: tabs[0], tabs }];
  const kernel = { log: () => {}, allowed: () => false, ctx: { subscriptions: [] } } as any;
  const opener = sessionOpener(kernel, { terminals: new SessionTerminals(), tabSessions: new TabSessions<any>({ tabs: () => record, mtimeMs: 1 }), held: () => new Map(), listedOn: () => undefined });
  const at = async (v: SessionView) => {
    const t = await opener.locate(v);
    return t.kind === "tab" ? { index: tabs.indexOf(t.tab as any), by: t.by } : t.kind;
  };
  return { opener, at };
}

beforeEach(() => void (editor.ran = []));

it("finds the tab a session is recorded in among tabs of the same name", async () => {
  const labels = ["Nightly check", "Nightly check", "Nightly check"];
  const { at } = open(labels, ["a", "b", "c"].map((sid, i) => ({ label: labels[i], sid })));
  expect(await at(row("b", "Nightly check"))).toEqual({ index: 1, by: "record" });
  expect(await at(row("c", "Renamed since"))).toEqual({ index: 2, by: "record" });
  expect(await at(row("closed", "Nightly check"))).toBe("closed"); // no tab of its own: it opens in a new one, not in theirs
});

it("goes by name where VS Code records nothing, an exact name before a similar one", async () => {
  const { at } = open(["Nightly", "Nightly check"]);
  expect(await at(row("b", "Nightly check"))).toEqual({ index: 1, by: "name" });
  expect(await at(row("c", "Weekly report"))).toBe("closed");
  expect(await at(row("d", "Weekly report", { transcriptPath: "/p/-other/d.jsonl" }))).toBe("ask"); // another folder's session
});

it("shows the recorded tab on a click", async () => {
  const { opener } = open(["Nightly check", "Nightly check"], [{ label: "Nightly check", sid: "a" }, { label: "Nightly check", sid: "b" }]);
  await opener.jumpToSession(row("b", "Nightly check"));
  expect(editor.ran.at(-1)).toEqual(["workbench.action.openEditorAtIndex", 1]);
});

// tests/fixtures/window.json: the tabs of a real window, names and ids replaced one for one.
it("every session of a real window with 140 tabs leads to its own tab", async () => {
  const { opener, at } = open(window.map((t) => t.label), window.map((t) => ({ label: t.label, sid: t.sid ?? undefined })));
  const held = window.flatMap((t, i) => (t.sid ? [{ ...t, sid: t.sid, i }] : []));
  const wrong = [];
  for (const t of held) if (JSON.stringify(await at(row(t.sid, t.title))) !== JSON.stringify({ index: t.i, by: "record" })) wrong.push(t.i);
  expect(wrong).toEqual([]);
  const check = await checkRows(held.map((t) => row(t.sid, t.title)), (v) => opener.locate(v), { right: 0, wrong: 0 });
  expect(check).toEqual({ rows: held.length, byName: 0, lost: [], clicks: { right: 0, wrong: 0 } });
});

it("the row check names the rows nothing can show", async () => {
  const { opener } = open(["Nightly check"]);
  const rows = [row("a", "Nightly check"), row("b", "Weekly report", { transcriptPath: "/p/-other/b.jsonl" }), row("c", "Gone", { bucket: "ended" })];
  expect(await checkRows(rows, (v) => opener.locate(v), { right: 2, wrong: 0 })).toEqual({ rows: 2, byName: 1, lost: ["b"], clicks: { right: 2, wrong: 0 } });
});
