import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { EditorRecord, TabClaims, pairTabs, parseEditorRecord } from "../src/editorRecord";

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
  const record = [{ label: "Same", sid: "a" }, { label: "Only", sid: "b" }, { label: "Same ", sid: "c" }, { label: "New" }];
  it("tells tabs of one name apart by their order", () => {
    expect(pairTabs(["Same", "Only", "Same ", "New"], record)).toEqual(["a", "b", "c", undefined]);
    expect(pairTabs(["Only", "Same", "New", "Same"], record)).toEqual(["b", "a", undefined, "c"]); // moved since
  });
  it("names no session where the record is behind", () => {
    expect(pairTabs(["Same", "Only"], record)).toEqual([undefined, "b"]); // one of the two was closed: nobody knows which
    expect(pairTabs(["Same", "Renamed", "Same", "Same"], record)).toEqual([undefined, undefined, undefined, undefined]);
    expect(pairTabs(["Only"], [])).toEqual([undefined]);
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
    expect(record.tabs()).toBeUndefined(); // no file yet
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
