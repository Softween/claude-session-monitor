/**
 * editorRecord.ts - which session each Claude Code tab of this window holds, read
 * from VS Code's own record of the window's editors: `state.vscdb` in the window's
 * workspace-storage folder keeps every tab with the state its page saved, the
 * session id included. The tab API gives only a label, and labels repeat: Claude
 * Code cuts them after 24 characters, and a session that hands its work on leaves a
 * tab of the same name behind.
 *
 * VS Code writes the record some seconds to a minute after a change. It is matched with
 * the open tabs by label (pairTabs) when it is newer than their last change, and a tab
 * keeps the session it was matched with (TabSessions). A tab without one is unknown
 * until the next write, and callers go by its label, as they do where there is no record: in a
 * remote window (it lies on the other computer), or in a VS Code without node:sqlite.
 *
 * No `vscode` import.
 */
import * as fs from "fs";
import { labelsMatchStrict } from "./view";

export interface RecordedTab {
  label: string;
  sid?: string; // none: a new conversation
  draft?: true; // its input is not empty
}

const RECORD_KEY = "memento/workbench.parts.editor";
const STILL_MS = 180_000; // VS Code writes a change down within a minute; more for a busy window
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
  const state = (typeof v.state === "string" ? JSON.parse(v.state) : v.state) as { sessionID?: unknown; draft?: unknown } | null | undefined;
  const sid = state?.sessionID;
  return { label: typeof v.title === "string" ? v.title : "", ...(typeof sid === "string" && sid ? { sid } : {}), ...(state?.draft ? { draft: true as const } : {}) };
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

/** The entry of each open Claude Code tab (`labels`, in screen order): the k-th tab of a label for its k-th entry, undefined where the label is not there as often in both. */
export function pairTabs(labels: readonly string[], record: readonly RecordedTab[]): (RecordedTab | undefined)[] {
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
    return entries?.[k];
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

/** The record of one window, read again only when its file changed and parsed only when its text did: the same array until then. */
export class EditorRecord {
  mtimeMs = -1; // of the file as last read
  blank = false; // it was read and names no editor: VS Code takes the entry out when a window has none
  private text: string | undefined;
  private parsed: readonly RecordedTab[] | undefined;

  constructor(
    private file: string | undefined, // undefined: a window without a folder
    private readonly read: (file: string) => string | undefined = readRecord,
  ) {}

  /** The recorded Claude Code tabs; undefined without a readable record. */
  tabs(): readonly RecordedTab[] | undefined {
    if (!this.file) return undefined;
    let text: string | undefined;
    let mtimeMs: number;
    try {
      ({ mtimeMs } = fs.statSync(this.file));
      if (mtimeMs === this.mtimeMs) return this.parsed;
      text = this.read(this.file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ERR_UNKNOWN_BUILTIN_MODULE" || code === "MODULE_NOT_FOUND") this.file = undefined; // no node:sqlite here, now or later
      return this.parsed; // no such file yet, or locked for a moment
    }
    this.mtimeMs = mtimeMs;
    this.blank = !text?.includes('"editorpart.state"');
    if (text === this.text) return this.parsed;
    this.text = text;
    try {
      this.parsed = text === undefined ? undefined : parseEditorRecord(text);
    } catch {
      this.parsed = undefined; // a format this code does not know
    }
    return this.parsed;
  }
}

/**
 * The session each open tab holds. A label pairs a tab with an entry only right after
 * VS Code wrote the record; from then on the session belongs to the tab itself,
 * however it is renamed or moved in its group (in another group it is a new tab). A record written before the tabs last changed says
 * nothing: two tabs of one name could have changed places since.
 */
export class TabSessions<T extends object> {
  private beganMs: number | undefined; // the first look at the tabs
  /** A record written since this began to watch the tabs was read. What the first look paired can be from before their last change. */
  private confirmed = false;
  private sids = new Map<T, string | undefined>();
  private last: readonly { tab: T; label: string }[] | undefined;
  private changedMs = 0; // when the tabs last changed: opened, closed, moved or renamed
  private pairedMs = 0; // when of() last matched them with a record
  private firstMs = new Map<T, number>(); // when each open tab was first seen
  private sure = new Set<T>(); // the tabs a record named that was written after they got their label
  private seen: readonly RecordedTab[] | undefined;
  private seenBlank = false; // that was no record because the window had no editor

  constructor(
    private readonly record: Pick<EditorRecord, "tabs" | "mtimeMs"> & Partial<Pick<EditorRecord, "blank">>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether `of` can be relied on for what cannot be taken back; undefined: no record here. */
  get settled(): boolean | undefined {
    return this.seen && this.confirmed;
  }

  /** Looks for a change of the tabs (screen order); call it with every tab event, so that the change is dated right. */
  note(tabs: readonly { tab: T; label: string }[]): void {
    const last = this.last;
    this.last = tabs;
    this.beganMs ??= this.now();
    const labels = new Map(last?.map((t) => [t.tab, t.label]));
    this.firstMs = new Map(tabs.map(({ tab }) => [tab, this.firstMs.get(tab) ?? this.now()]));
    this.sure = new Set(tabs.filter((t) => this.sure.has(t.tab) && labels.get(t.tab) === t.label).map((t) => t.tab));
    if (last && (last.length !== tabs.length || tabs.some((t, i) => t.tab !== last[i].tab || t.label !== last[i].label))) {
      this.changedMs = this.now();
      this.seen = this.record.tabs(); // from before the change: only another text can tell of it, the file is written for other reasons too
      this.seenBlank = !!this.record.blank;
    }
  }

  /** The session of each of `tabs`, undefined where it is not known. */
  of(tabs: readonly { tab: T; label: string }[]): (string | undefined)[] {
    this.note(tabs);
    const recorded = this.record.tabs();
    if (recorded !== this.seen) {
      const watched = this.seen !== undefined || this.seenBlank;
      this.seen = recorded;
      if (!recorded) {
        this.sids.clear();
        this.sure.clear();
      } else if (this.record.mtimeMs >= this.changedMs) {
        const entries = pairTabs(tabs.map((t) => t.label), recorded);
        const known = this.confirmed ? this.sids : new Map<T, string | undefined>();
        this.sids = new Map(tabs.map((t, i) => [t.tab, entries[i] ? entries[i]?.sid : known.get(t.tab)]));
        this.pairedMs = this.now();
        this.confirmed ||= watched;
        if (watched) tabs.forEach((t, i) => entries[i] && this.sure.add(t.tab));
      }
    }
    this.seenBlank = !!this.record.blank;
    return tabs.map((t) => this.sids.get(t.tab));
  }

  /** A tab of the session may hold an unsent message. VS Code writes one down within a minute. */
  drafted(sid: string): boolean {
    return this.record.tabs()?.some((t) => t.sid === sid && t.draft) ?? true;
  }

  /**
   * Whether `tab` was open at `ms` and what of() last said of it is from after its last new label. After `/clear` a tab goes on
   * with a new session under a new label, and the record names the old one for up to a minute more. Where nobody sits the
   * record is not written for hours, and the first one of a new window is of unknown age: what they say holds once no tab has
   * changed for longer than a late write takes, if it was read after the last change.
   */
  sureSince(tab: T, ms: number): boolean {
    const still = this.pairedMs >= this.changedMs && this.now() - Math.max(this.beganMs ?? Infinity, this.changedMs) >= STILL_MS && this.sids.get(tab) !== undefined;
    return (still || this.sure.has(tab)) && (this.firstMs.get(tab) ?? Infinity) <= ms;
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
