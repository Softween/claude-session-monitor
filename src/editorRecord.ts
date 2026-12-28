/**
 * editorRecord.ts - which session each Claude Code tab of this window holds, read
 * from VS Code's own record of the window's editors: `state.vscdb` in the window's
 * workspace-storage folder keeps every tab with the state its page saved, the
 * session id included. The tab API gives only a label, and labels repeat: Claude
 * Code cuts them after 24 characters, and a session that hands its work on leaves a
 * tab of the same name behind.
 *
 * VS Code writes the record some seconds after a change, so it is matched with the
 * open tabs by label: only a label that is there as often in both counts, the k-th
 * tab with it for the k-th entry. Any other tab has no known session until the next
 * write, and callers go by its label, as they do where there is no record: in a
 * remote window (it lies on the other computer), or in a VS Code without node:sqlite.
 *
 * No `vscode` import.
 */
import * as fs from "fs";
import { labelsMatchStrict } from "./view";

export interface RecordedTab {
  label: string;
  sid?: string; // none: a new conversation
}

const RECORD_KEY = "memento/workbench.parts.editor";
const norm = (label: string): string => label.replace(/\s+/g, " ").trim();

interface GridNode {
  type?: unknown;
  data?: unknown;
}

/** One stored editor: a Claude Code tab, or undefined for any other. */
function recordedTab(entry: { value?: unknown }): RecordedTab | undefined {
  if (typeof entry?.value !== "string" || !entry.value.includes("claudeVSCodePanel")) return undefined;
  const v = JSON.parse(entry.value) as { viewType?: unknown; title?: unknown; state?: unknown };
  if (typeof v.viewType !== "string" || !v.viewType.endsWith("claudeVSCodePanel")) return undefined;
  const state = (typeof v.state === "string" ? JSON.parse(v.state) : v.state) as { sessionID?: unknown } | null | undefined;
  const sid = state?.sessionID;
  return { label: typeof v.title === "string" ? v.title : "", ...(typeof sid === "string" && sid ? { sid } : {}) };
}

/** The Claude Code tabs of a stored record, group after group as laid out on screen. Throws on anything that is no such record. */
export function parseEditorRecord(text: string): RecordedTab[] {
  const out: RecordedTab[] = [];
  const walk = (node: GridNode): void => {
    if (node.type === "branch") (node.data as GridNode[]).forEach(walk);
    else for (const entry of (node.data as { editors: { value?: unknown }[] }).editors) {
      const tab = recordedTab(entry);
      if (tab) out.push(tab);
    }
  };
  walk((JSON.parse(text) as { "editorpart.state": { serializedGrid: { root: GridNode } } })["editorpart.state"].serializedGrid.root);
  return out;
}

/** The session of each open Claude Code tab (`labels`, in screen order), undefined where the record does not tell. */
export function pairTabs(labels: readonly string[], record: readonly RecordedTab[]): (string | undefined)[] {
  const recorded = new Map<string, RecordedTab[]>();
  for (const t of record) recorded.set(norm(t.label), [...(recorded.get(norm(t.label)) ?? []), t]);
  const open = new Map<string, number>();
  for (const l of labels) open.set(norm(l), (open.get(norm(l)) ?? 0) + 1);
  const next = new Map<string, number>();
  return labels.map((l) => {
    const key = norm(l);
    const entries = recorded.get(key);
    if (!key || entries?.length !== open.get(key)) return undefined;
    const k = next.get(key) ?? 0;
    next.set(key, k + 1);
    return entries?.[k].sid;
  });
}

interface Sqlite {
  DatabaseSync: new (file: string, options: { readOnly: boolean }) => { prepare(sql: string): { get(key: string): { value?: unknown } | undefined }; close(): void };
}

/** The record's text; throws while VS Code holds the file, or without node:sqlite (Node before 22.5). */
function readRecord(file: string): string | undefined {
  const { DatabaseSync } = require("node:sqlite") as Sqlite;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const value = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(RECORD_KEY)?.value;
    return typeof value === "string" ? value : value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : undefined;
  } finally {
    db.close();
  }
}

/** The record of one window, read again only when its file changed and parsed only when its text did. */
export class EditorRecord {
  private mtimeMs = -1;
  private text: string | undefined;
  private parsed: RecordedTab[] | undefined;

  constructor(
    private readonly file: string | undefined, // undefined: a window without a folder
    private readonly read: (file: string) => string | undefined = readRecord,
  ) {}

  /** The recorded Claude Code tabs; undefined without a readable record. */
  tabs(): readonly RecordedTab[] | undefined {
    if (!this.file) return undefined;
    try {
      const { mtimeMs } = fs.statSync(this.file);
      if (mtimeMs === this.mtimeMs) return this.parsed;
      const text = this.read(this.file);
      if (text !== this.text) this.parsed = text === undefined ? undefined : parseEditorRecord(text);
      this.text = text;
      this.mtimeMs = mtimeMs;
    } catch {
      // Locked for a moment, or no such file: what was read last still pairs by label.
    }
    return this.parsed;
  }
}

/**
 * Hands each open Claude Code tab to one session: by the recorded id, else by title among the tabs whose session is
 * not known, so a tab known to hold one session never answers for another of the same name.
 */
export class TabClaims<T extends { label: string; sid?: string }> {
  readonly held = new Map<string, T>(); // by session id

  constructor(private readonly free: T[]) {}

  /** The session's tab leaves the free ones; false when it has none here. */
  take(sid: string, titles: readonly string[]): boolean {
    let i = this.free.findIndex((t) => t.sid === sid);
    for (const title of titles) {
      if (i >= 0) break;
      i = this.free.findIndex((t) => t.sid === undefined && labelsMatchStrict(t.label, title));
    }
    if (i < 0) return false;
    this.held.set(sid, this.free.splice(i, 1)[0]);
    return true;
  }
}
