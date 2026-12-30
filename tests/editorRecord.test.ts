import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { EditorRecord, TabClaims, TabSessions, pairTabs, parseEditorRecord, type RecordedTab } from "../src/editorRecord";

const claude = (title: string, state?: unknown) => ({
  id: "workbench.editors.webviewInput",
  value: JSON.stringify({ viewType: "mainThreadWebview-claudeVSCodePanel", title, state }),
});
const file = { id: "workbench.editors.files.fileEditorInput", value: JSON.stringify({ resourceJSON: { path: "/a.ts" } }) };
const leaf = (...editors: unknown[]) => ({ type: "leaf", data: { id: 1, editors } });
const stored = (root: unknown) => JSON.stringify({ "editorpart.state": { serializedGrid: { root }, activeGroup: 1 } });

describe("parseEditorRecord", () => {
  it("lists the Claude Code tabs of every group in screen order with the session each holds", () => {
    const text = stored({
      type: "branch",
      data: [leaf(claude("One", JSON.stringify({ sessionID: "s1" })), file), { type: "branch", data: [leaf(claude("Two", { sessionID: "s2" })), leaf(claude("New"))] }],
    });
    expect(parseEditorRecord(text)).toEqual([{ label: "One", sid: "s1" }, { label: "Two", sid: "s2" }, { label: "New" }]);
  });
  it("throws on anything else", () => {
    for (const text of ["", "{}", '{"editorpart.state":{}}']) expect(() => parseEditorRecord(text)).toThrow();
  });
});

describe("pairTabs", () => {
  const sids = (labels: string[], entries: RecordedTab[]) => pairTabs(labels, entries).map((e) => e?.sid);
  const record = [{ label: "Same", sid: "a" }, { label: "Only", sid: "b" }, { label: "Same ", sid: "c" }, { label: "New" }];
  it("tells tabs of one name apart by their order", () => {
    expect(sids(["Same", "Only", "Same ", "New"], record)).toEqual(["a", "b", "c", undefined]);
    expect(sids(["Only", "Same", "New", "Same"], record)).toEqual(["b", "a", undefined, "c"]); // moved since
  });
  it("names no session where the record is behind", () => {
    expect(sids(["Same", "Only"], record)).toEqual([undefined, "b"]); // one of the two was closed: nobody knows which
    expect(sids(["Same", "Renamed", "Same", "Same"], record)).toEqual([undefined, undefined, undefined, undefined]);
    expect(sids(["Only"], [])).toEqual([undefined]);
  });
});

describe("TabSessions", () => {
  /** Tabs a, b of one name and c; `write` is VS Code writing its record at `ms`. */
  function build() {
    const t = { a: { tab: { id: "a" }, label: "Same" }, b: { tab: { id: "b" }, label: "Same" }, c: { tab: { id: "c" }, label: "Only" } };
    const record = { tabs: () => state, mtimeMs: 10 };
    let state: readonly RecordedTab[] | undefined = [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "Only", sid: "sc" }];
    let ms = 100;
    const sessions = new TabSessions<{ id: string }>(record, () => ms);
    return { t, record, sessions, at: (n: number) => void (ms = n), write: (n: number, tabs: RecordedTab[]) => ((state = tabs), (record.mtimeMs = n)) };
  }
  it("keeps a session with its tab when tabs of one name change places, before and after the record is written", () => {
    const { t, sessions, at, write } = build();
    expect(sessions.of([t.a, t.b, t.c])).toEqual(["sa", "sb", "sc"]);
    at(200);
    expect(sessions.of([t.b, t.a, t.c])).toEqual(["sb", "sa", "sc"]);
    write(150, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "Only", sid: "sc" }]); // from before the move
    expect(sessions.of([t.b, t.a, t.c])).toEqual(["sb", "sa", "sc"]);
    write(250, [{ label: "Same", sid: "sb" }, { label: "Same", sid: "sa" }, { label: "Only", sid: "sc" }]);
    expect(sessions.of([t.b, t.a, t.c])).toEqual(["sb", "sa", "sc"]);
  });
  it("does not take a record from before the change for a new one because the file was written again", () => {
    const { t, record, sessions, at, write } = build();
    sessions.of([t.a, t.b, t.c]);
    write(150, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "Only", sid: "sc" }]);
    at(200);
    sessions.note([t.b, t.a, t.c]); // the tab event, before the next look
    record.mtimeMs = 250; // another entry of the file
    expect(sessions.of([t.b, t.a, t.c])).toEqual(["sb", "sa", "sc"]);
    write(300, [{ label: "Same", sid: "sb" }, { label: "Same", sid: "sa" }, { label: "Only", sid: "next" }]);
    expect(sessions.of([t.b, t.a, t.c])).toEqual(["sb", "sa", "next"]);
  });
  it("knows nothing of a tab that took the place of one with its name until the next write", () => {
    const { t, sessions, at, write } = build();
    sessions.of([t.a, t.b, t.c]);
    at(200);
    const fresh = { tab: { id: "d" }, label: "Same" };
    expect(sessions.of([t.b, fresh, t.c])).toEqual(["sb", undefined, "sc"]);
    write(250, [{ label: "Same", sid: "sb" }, { label: "Same", sid: "sd" }, { label: "Only", sid: "sc" }]);
    expect(sessions.of([t.b, fresh, t.c])).toEqual(["sb", "sd", "sc"]);
  });
  it("forgets the session of a tab that VS Code recorded without one", () => {
    const { t, sessions, at, write } = build();
    sessions.of([t.a, t.b, t.c]);
    at(200);
    write(250, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "Only" }]);
    expect(sessions.of([t.a, t.b, t.c])).toEqual(["sa", "sb", undefined]);
  });
  it("is settled once a record came that was written while it watched, and keeps nothing it only took from the first", () => {
    const { t, sessions, write } = build();
    expect(sessions.of([t.a, t.b, t.c])).toEqual(["sa", "sb", "sc"]); // could be from before the tabs last changed
    expect(sessions.settled).toBe(false);
    write(250, [{ label: "Same", sid: "sa" }, { label: "Only", sid: "sc" }]);
    expect(sessions.of([t.a, t.b, t.c])).toEqual([undefined, undefined, "sc"]);
    expect(sessions.settled).toBe(true);
  });
  it("follows a tab that was renamed, and one that goes on with another session", () => {
    const { t, sessions, at, write } = build();
    sessions.of([t.a, t.b, t.c]);
    at(200);
    const renamed = { ...t.c, label: "New name" };
    expect(sessions.of([t.a, t.b, renamed])).toEqual(["sa", "sb", "sc"]);
    write(250, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "New name", sid: "next" }]);
    expect(sessions.of([t.a, t.b, renamed])).toEqual(["sa", "sb", "next"]);
  });
  it("is sure of a tab only by a record written since the tab got its label, and only for a time when it was open", () => {
    const { t, record, sessions, at, write } = build();
    const now = [t.a, t.b, t.c];
    const sure = (ms: number): boolean[] => (sessions.of([...now]), now.map(({ tab }) => sessions.sureSince(tab, ms)));
    expect(sure(100)).toEqual([false, false, false]); // the first look: a record of unknown age
    write(150, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "Only", sid: "sc" }]);
    expect(sure(100)).toEqual([true, true, true]);
    expect(sure(99)).toEqual([false, false, false]);
    at(200);
    now[2] = { ...t.c, label: "New name" };
    expect(sure(100)).toEqual([true, true, false]);
    record.mtimeMs = 250; // another entry of the file
    expect(sure(100)).toEqual([true, true, false]);
    now[2] = t.c; // back again: which of the two times the record is from cannot be told
    expect(sure(100)).toEqual([true, true, false]);
    now[2] = { ...t.c, label: "New name" };
    sessions.note([...now]); // the tab event
    write(300, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "New name", sid: "next" }]);
    expect(sure(100)).toEqual([true, true, true]);
    at(400);
    now[0] = { tab: { id: "a again" }, label: "Same" };
    sessions.note([...now]);
    write(450, [{ label: "Same", sid: "sa" }, { label: "Same", sid: "sb" }, { label: "New name", sid: "next" }]);
    expect([sure(399), sure(400)]).toEqual([[false, true, true], [true, true, true]]);
    expect(sessions.sureSince(t.a.tab, 1000)).toBe(false); // it is gone
  });

  it("is sure of tabs that stand still although their record is not written again, until one changes", () => {
    const { t, record, sessions, at } = build();
    const now = [t.a, t.b, t.c];
    const sure = (): boolean[] => (sessions.of([...now]), now.map(({ tab }) => sessions.sureSince(tab, 100)));
    expect(sure()).toEqual([false, false, false]);
    at(100 + 179_999);
    expect(sure()).toEqual([false, false, false]);
    at(100 + 180_000);
    expect(sure()).toEqual([true, true, true]);
    record.mtimeMs = 200_000; // another entry of the file
    expect(sure()).toEqual([true, true, true]);
    now[2] = { ...t.c, label: "New name" };
    at(1_000_000);
    expect(sure()).toEqual([false, false, false]);
    at(9_000_000); // the new label has to come with a record of its own
    expect(sure()).toEqual([false, false, false]);
  });

  it("is sure of the first tab of an empty window as soon as VS Code has recorded it", () => {
    const record = { tabs: (): RecordedTab[] | undefined => recorded, mtimeMs: Infinity, blank: true };
    let recorded: RecordedTab[] | undefined;
    const sessions = new TabSessions<object>(record, () => 100);
    const tab = {};
    const sure = (): boolean => (sessions.of([{ tab, label: "New" }]), sessions.sureSince(tab, 100));
    sessions.of([]);
    expect(sure()).toBe(false);
    Object.assign(record, { blank: false });
    recorded = [{ label: "New", sid: "s" }];
    expect([sure(), sessions.settled]).toEqual([true, true]);
  });

  it("is sure of the tabs of a window whose record could not be read before, once that had time to be written anew", () => {
    let recorded: RecordedTab[] | undefined;
    let ms = 100;
    const sessions = new TabSessions<object>({ tabs: () => recorded, mtimeMs: Infinity }, () => ms);
    const tab = {};
    sessions.note([]);
    ms = 200;
    const sure = (): boolean => (sessions.of([{ tab, label: "New" }]), sessions.sureSince(tab, 200));
    expect(sure()).toBe(false);
    ms = 60_000;
    recorded = [{ label: "New", sid: "s" }];
    expect(sure()).toBe(false);
    ms = 200 + 179_999;
    expect(sure()).toBe(false);
    ms = 200 + 180_000;
    expect(sure()).toBe(true);
  });
});

describe("TabClaims", () => {
  it("gives a session its recorded tab, and no tab that is known to hold another", () => {
    const claims = new TabClaims([{ label: "Nightly check", sid: "old" }, { label: "Nightly check", sid: "new" }]);
    expect(claims.take("new", ["Nightly check"])).toBe(true);
    expect(claims.take("third", ["Nightly check"])).toBe(false);
    expect(claims.held.get("new")).toEqual({ label: "Nightly check", sid: "new" });
  });
  it("goes by name for a tab whose session is not known, once per tab", () => {
    const claims = new TabClaims([{ label: "Nightly check" }]);
    expect(claims.take("a", ["Other title", "Nightly check"])).toBe(true);
    expect(claims.take("b", ["Nightly check"])).toBe(false);
  });
});

describe("EditorRecord", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-record-"));
  const db = path.join(dir, "state.vscdb");
  afterEach(() => fs.rmSync(db, { force: true }));
  const text = (sid: string) => stored(leaf(claude("One", { sessionID: sid })));

  it("reads again only when the file changed, and keeps what it knew while the file cannot be read", () => {
    let reads = 0;
    let next: () => string | undefined = () => text("s1");
    const record = new EditorRecord(db, () => (reads++, next()));
    expect([record.tabs(), record.blank]).toEqual([undefined, false]); // no file yet
    fs.writeFileSync(db, "1");
    expect(record.tabs()).toEqual([{ label: "One", sid: "s1" }]);
    record.tabs();
    expect(reads).toBe(1);
    fs.utimesSync(db, 1, 1);
    next = () => {
      throw new Error("database is locked");
    };
    expect(record.tabs()).toEqual([{ label: "One", sid: "s1" }]);
    next = () => text("s2");
    expect(record.tabs()).toEqual([{ label: "One", sid: "s2" }]); // the failed read is made up for
  });
  it("does not read a record it cannot use again and again", () => {
    let reads = 0;
    fs.writeFileSync(db, "1");
    const unknown = new EditorRecord(db, () => (reads++, "{}"));
    unknown.tabs();
    expect(unknown.tabs()).toBeUndefined();
    expect(unknown.blank).toBe(true); // what VS Code leaves of a window without an editor
    const without = new EditorRecord(db, () => {
      reads++;
      throw Object.assign(new Error("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
    });
    without.tabs();
    expect(without.tabs()).toBeUndefined();
    expect(reads).toBe(2);
  });
  it("has nothing to tell in a window without a folder", () => {
    expect(new EditorRecord(undefined).tabs()).toBeUndefined();
  });

  const sqlite = (() => {
    try {
      return require("node:sqlite") as { DatabaseSync: new (f: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
    } catch {
      return undefined; // Node before 22.5
    }
  })();
  it.runIf(sqlite)("reads VS Code's own database", () => {
    const d = new sqlite!.DatabaseSync(db);
    d.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    const put = (value: unknown) => d.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("memento/workbench.parts.editor", value);
    put(text("s1"));
    const record = new EditorRecord(db);
    expect(record.tabs()).toEqual([{ label: "One", sid: "s1" }]);
    put(Buffer.from(text("s2")));
    d.close();
    fs.utimesSync(db, 2, 2);
    expect(record.tabs()).toEqual([{ label: "One", sid: "s2" }]);
  });
});
