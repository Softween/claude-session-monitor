/**
 * dailyReload.ts - reload the window once it has been open a long time, or the
 * Claude Code tabs hold too much memory (claudeSessionMonitor.dailyReload, off by default).
 *
 * A window that holds many Claude Code tabs grows: after 17 hours one held
 * 10 GB in its renderer and extension host, 3 GB when fresh. A reload gives the
 * memory back, as long as no Claude Code tab is in front while it happens
 * (features/reloadCover.ts), but it stops every Claude Code session in the
 * window (each `claude` process is a child of the extension host); they come
 * back as their tabs are shown. So it waits for a calm moment: the extension host has run
 * dailyReloadAfterHours, none of this window's sessions has had work in flight
 * (a running turn or background agents) for 2 minutes, the monitor runs no tab
 * automation, and keyboard and mouse have
 * been idle dailyReloadIdleMinutes. An unreadable idle time never reloads.
 * It is also due, before those hours, once the process that draws the Claude
 * Code tabs of all windows holds dailyReloadMemoryGB (tabMemory.ts): at least 4 h
 * after this window's last reload, 1 h from 6.5 GB, and the window with more loaded
 * tabs first, for 30 minutes.
 * Checked every minute; when due, a notification gives 20 s and a "Not now"
 * button (an hour's snooze), and the window reloads only if the moment is still
 * calm after them.
 * A window may never be calm (one waited 12 h until its tabs crashed, 2026-12-28).
 * So the window that goes first may reload with one session at work once it has
 * been over the limit for 2 hours, and from 6.5 GB it says so once per start, however
 * long the last reload is ago, with a button that reloads at once.
 */
import * as vscode from "vscode";
import { withTimeout } from "./remote";
import { NEAR_GB, STALE_MS, type TabMemory, memoryGapMs } from "./tabMemory";

export const TICK_MS = 60_000;
export const QUIET_MS = 2 * 60_000; // no working session for this long
export const COUNTDOWN_MS = 20_000; // from the notification to the reload
export const SNOOZE_MS = 60 * 60_000; // "Not now", and a reload that did not happen
export const NOT_NOW = "Not now";
export const RELOAD_COMMAND = "workbench.action.reloadWindow";
const HOUR_MS = 3_600_000;
const FIRST_VALUE_MS = 5 * 60_000; // up this long, the memory a reload left behind is logged once; before it, the process of the old window may still be there
export const PATIENCE_MS = 2 * HOUR_MS; // over the limit this long without a calm moment, one working session may be cut off: a crash cuts off all of them
const TURN_MS = 30 * 60_000; // how long a window with more tabs goes first: it may never be calm (one was due for 5 h before the crash of 2026-12-25)
const MEMORY_READ_MS = 15_000; // longest wait for the memory: the hours rule goes on without it, and a later answer counts at the next check
const COVER_WAIT_MS = 60_000; // longest wait for the text tab: each step took up to 16 s in a hidden remote window
// 5 GB is 67 % of the smallest size at which the process that draws the tabs died: 7.5 GB, twice on 2026-12-31 (8.3 on 2026-12-28, 9.6 on 2026-12-25).
const DEFAULTS: Readonly<ReloadSettings> = { enabled: false, afterHours: 20, idleMinutes: 5, memoryGb: 5, turkish: false };

/** The notice near the crash size and its button. */
const TEXTS = {
  en: {
    notice: (gb: string): string => `The Claude Code tabs hold ${gb} GB of memory. Around 7.5 GB they can all turn grey. Reloading the window frees the memory but cuts off sessions that work; they continue when you return to their tabs.`,
    button: "Reload window",
  },
  tr: {
    notice: (gb: string): string => `Claude sekmeleri ${gb.replace(".", ",")} GB bellek tutuyor. 7,5 GB civarında hepsi griye dönebilir. Pencereyi yenilersen bellek boşalır; çalışan oturumlar yarıda kesilir, sekmelerine dönünce sürer.`,
    button: "Pencereyi yenile",
  },
} as const;

export type ReloadAction = "off" | "young" | "snoozed" | "busy" | "user-active" | "idle-unknown" | "reload";

/** Whether the memory limit makes a reload due, or why not. */
export type MemoryState = "off" | "unreadable" | "below" | "early" | "no-tabs" | "not-first" | "due";

export interface Decision {
  action: ReloadAction;
  detail: string;
  memory?: MemoryState; // of a young window
  notice?: string; // why the window reloads, when not for its hours
}

/** What the decision reads. */
export interface DecisionInput {
  enabled: boolean;
  uptimeMs: number; // of the extension host
  afterMs: number; // dailyReloadAfterHours
  snoozedUntil: number; // epoch ms; 0: not snoozed
  nowMs: number;
  working: number; // this window's sessions mid-turn
  mayCut?: number; // working sessions that do not hold the reload: 0 before PATIENCE_MS over the memory limit
  quietMs: number; // how long `working` has been at most that
  busy: boolean; // the monitor runs a tab automation
  idleMs: number | undefined; // since the last keyboard or mouse input; undefined: unreadable
  idleMinMs: number; // dailyReloadIdleMinutes
  memory?: TabMemory & { limitGb: number }; // dailyReloadMemoryGB; undefined: no limit
}

type TimeInput = Pick<DecisionInput, "enabled" | "uptimeMs" | "afterMs" | "snoozedUntil" | "nowMs" | "memory">;

const hours = (ms: number): string => (ms / HOUR_MS).toFixed(1);
const minutes = (ms: number): number => Math.floor(ms / 60_000);

/** The memory limit's answer, in words for the log; anything unknown is not due. */
function memoryGate({ memory: m, uptimeMs }: Pick<TimeInput, "memory" | "uptimeMs">): { state: MemoryState; text: string } {
  if (!m) return { state: "off", text: "" };
  if (m.gb === undefined) return { state: "unreadable", text: "memory of the Claude Code tabs unreadable" };
  const text = `Claude Code tabs at ${m.gb.toFixed(1)} GB, limit ${m.limitGb} GB`;
  if (m.gb < m.limitGb) return { state: "below", text };
  const gapMs = memoryGapMs(m.gb);
  if (uptimeMs < gapMs) return { state: "early", text: `${text}, which counts from ${gapMs / HOUR_MS} h up` };
  if (!m.loaded) return { state: "no-tabs", text: `${text}, ${m.loaded === 0 ? "none loaded in this window" : "this window's share unreadable"}` };
  if (!m.first) return { state: "not-first", text: `${text}, a window with more of them goes first` };
  return { state: "due", text };
}

/** Why a reload is due, the hours first; undefined when it is not. */
function dueReason(i: TimeInput): string | undefined {
  if (i.uptimeMs >= i.afterMs) return `up ${hours(i.uptimeMs)} h`;
  const m = memoryGate(i);
  return m.state === "due" ? `up ${hours(i.uptimeMs)} h, ${m.text}` : undefined;
}

/** off, young or snoozed, from the settings, the clocks and the memory alone; undefined once the reload is due. */
export function timeGate(i: TimeInput): Decision | undefined {
  if (!i.enabled) return { action: "off", detail: "off" };
  const why = dueReason(i);
  if (why === undefined) {
    const m = memoryGate(i);
    return { action: "young", memory: m.state, detail: `not due yet (up ${hours(i.uptimeMs)} h, due at ${hours(i.afterMs)} h${m.text && `; ${m.text}`})` };
  }
  if (i.nowMs < i.snoozedUntil) return { action: "snoozed", detail: `due (${why}), snoozed for ${Math.ceil((i.snoozedUntil - i.nowMs) / 60_000)} min` };
  return undefined;
}

/** Whether to reload now; anything unknown keeps the window as it is. */
export function decide(i: DecisionInput): Decision {
  const gate = timeGate(i);
  if (gate) return gate;
  const why = dueReason(i);
  if (i.busy) return { action: "busy", detail: `due (${why}), waiting (tab automation running)` };
  if (i.working > (i.mayCut ?? 0)) return { action: "busy", detail: `due (${why}), waiting (${i.working} working)` };
  if (i.quietMs < QUIET_MS) return { action: "busy", detail: `due (${why}), waiting (${i.mayCut ? `at most ${i.mayCut}` : "no"} session working for ${Math.floor(i.quietMs / 1000)} s of ${QUIET_MS / 1000})` };
  if (i.idleMs === undefined) return { action: "idle-unknown", detail: `due (${why}), waiting (keyboard and mouse idle time unreadable)` };
  if (i.idleMs < i.idleMinMs) return { action: "user-active", detail: `due (${why}), waiting (input ${minutes(i.idleMs)} min ago, needs ${minutes(i.idleMinMs)} min)` };
  const detail = `${why}, idle ${minutes(i.idleMs)} min, ${i.working} working`;
  if (!i.memory || (i.uptimeMs >= i.afterMs && i.working === 0)) return { action: "reload", detail };
  const cut = i.working > 0 ? `; ${i.working} session still works and is cut off` : "";
  return { action: "reload", detail, notice: `the Claude Code tabs hold ${i.memory.gb?.toFixed(1)} GB of memory, limit ${i.memory.limitGb} GB${cut}` };
}

/** A running Claude process as ~/.claude/sessions/<pid>.json records it. */
export interface SessionLoad {
  sessionId: string;
  status?: string; // Claude Code's own "busy" | "idle"; absent on a CLI that records none
}

/**
 * How many of this window's sessions have work in flight. Claude Code's own
 * status wins where a session has one: a session whose turn ended while its
 * background agents still run is "busy" there and not in the panel's working
 * group (measured 2026-11-27: 4 of 18 busy sessions). A session without a
 * status counts when the panel shows it working. `own` undefined: ownership
 * could not be read, so every session counts.
 */
export function inFlight(live: readonly SessionLoad[], panelWorking: readonly string[], own: ReadonlySet<string> | undefined): number {
  const status = new Map(live.map((s) => [s.sessionId, s.status] as const));
  const working = new Set(panelWorking);
  let n = 0;
  for (const sid of new Set([...status.keys(), ...working])) {
    if (own && !own.has(sid)) continue;
    const st = status.get(sid);
    if (st === undefined ? working.has(sid) : st === "busy") n++;
  }
  return n;
}

export interface ReloadSettings {
  enabled: boolean;
  afterHours: number;
  idleMinutes: number;
  memoryGb: number; // 0: no limit
  turkish: boolean; // closingStatusMarkers, the switch for Turkish conventions
}

/** What the reload needs from runtime.ts. */
export interface DailyReloadDeps {
  kept: ReloadKept;
  log(msg: string): void;
  idleMs(): Promise<number | undefined>; // since the last keyboard or mouse input; undefined: unreadable
  working(): Promise<number>; // this window's sessions in the panel's working group
  busy(): boolean; // a tab wake or a resume sweep runs
  tabMemory(): Promise<TabMemory>; // tabMemory.ts
  cover(turkish: boolean): Promise<void>; // a text tab in front of the Claude Code tabs (features/reloadCover.ts)
  uncover(): void; // it goes again: the window does not reload
}

/** DailyReloadDeps plus the editor and the clocks; activateDailyReload fills them in. */
export interface ReloaderDeps extends DailyReloadDeps {
  settings(): ReloadSettings;
  uptimeMs(): number;
  now(): number;
  warn(text: string, ...buttons: string[]): Thenable<string | undefined>;
  reload(): Thenable<unknown>;
}

/** What the window still knows after another build of the extension took over (Kept in loadRuntime.ts). */
export interface ReloadKept {
  snoozedUntil: number; // epoch ms; 0: not snoozed
  noticeShown: boolean; // once per window start: a reload starts a new extension host
  asked: boolean; // the notice's button was pressed and the window has not reloaded yet; the notice may be from the build before
  overSince?: number; // when this window, first in turn, was first seen over the memory limit
  waitingSince?: number; // when a window with more tabs first held this one back
  loadedTabs?: Set<vscode.Tab>; // the Claude Code tabs whose page is loaded (loadedClaudeTabs)
}

/** The minute check, the 20 s countdown and the reload. */
export class DailyReloader {
  private lastAction = "off"; // a decision is logged when its action changes, a young window's also when its memory state does
  private firstValueLogged = false;
  private lastRead: { m: TabMemory; at: number } | undefined; // the newest answer about the memory
  private quietSince: number | undefined; // when `working` was last seen fall to what may be cut off
  private nearGb: number | undefined; // the memory, while it is close to the crash size and this window goes first
  private running = false; // a check or a countdown is in progress
  private disposed = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private countdownTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly kept: ReloadKept;

  constructor(private readonly deps: ReloaderDeps) {
    this.kept = deps.kept;
  }

  start(): void {
    this.interval = setInterval(() => void this.tick(), TICK_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.interval);
    clearTimeout(this.countdownTimer);
  }

  /** A check or its countdown runs, or the user asked for the reload. */
  busy(): boolean {
    return this.running || this.kept.asked;
  }

  /** One check; when it says reload, the countdown. Resolves once both are over. */
  async tick(): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      const d = await this.check();
      if (d.action === "reload" && !this.kept.asked) await this.countdown(d);
      else if (this.nearGb !== undefined && !this.kept.noticeShown) this.showNotice(this.nearGb);
      if (this.kept.asked) await this.reloadAsked();
    } catch (e: unknown) {
      this.deps.log(`daily reload: check failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  }

  /** The memory with its limit; read on every check, because the other windows need this one's note. */
  private async memory(limitGb: number): Promise<DecisionInput["memory"]> {
    const read = async (): Promise<void> => {
      this.lastRead = { m: await this.deps.tabMemory(), at: this.deps.now() };
    };
    await withTimeout(read, MEMORY_READ_MS, undefined).catch(() => (this.lastRead = undefined));
    // Two hidden remote windows had their answer 1 s after the wait ended, every minute for hours (2026-12-27).
    const m: TabMemory = this.lastRead && this.deps.now() - this.lastRead.at < STALE_MS ? this.lastRead.m : { first: false };
    const up = this.deps.uptimeMs();
    if (!this.firstValueLogged && m.gb !== undefined && up >= FIRST_VALUE_MS) {
      this.firstValueLogged = true;
      this.deps.log(`daily reload: Claude Code tabs at ${m.gb.toFixed(1)} GB ${minutes(up)} min after the start`);
    }
    // Without the 30 minutes' turn below: a window that only waited may not hold the memory itself.
    const over = (gb: number, uptimeMs: number): boolean => memoryGate({ memory: { ...m, limitGb: gb }, uptimeMs }).state === "due";
    if (up >= FIRST_VALUE_MS && over(Math.max(NEAR_GB, limitGb), Infinity)) this.nearGb = m.gb; // telling cuts nothing off: it does not wait for the gap
    if (m.gb !== undefined) { // an unreadable minute keeps the turn and the wait
      this.kept.overSince = over(limitGb, up) ? this.kept.overSince ?? this.deps.now() : undefined;
      const heldBack = !m.first && m.gb >= limitGb && up >= memoryGapMs(m.gb);
      this.kept.waitingSince = heldBack ? this.kept.waitingSince ?? this.deps.now() : undefined;
    }
    const waited = this.kept.waitingSince !== undefined && this.deps.now() - this.kept.waitingSince >= TURN_MS;
    return { ...m, first: m.first || waited, limitGb };
  }

  /** The decision now; the sessions and the idle time are read only once the reload is due. */
  private async check(): Promise<Decision> {
    const s = this.deps.settings();
    this.nearGb = undefined;
    const memory = s.enabled && s.memoryGb > 0 ? await this.memory(s.memoryGb) : undefined;
    const time: TimeInput = { enabled: s.enabled, uptimeMs: this.deps.uptimeMs(), afterMs: s.afterHours * HOUR_MS, snoozedUntil: this.kept.snoozedUntil, nowMs: this.deps.now(), memory };
    const early = timeGate(time);
    if (early) {
      this.quietSince = undefined; // sessions are not watched meanwhile: the quiet starts again
      return this.note(early);
    }
    const [working, idleMs] = await Promise.all([this.deps.working(), this.deps.idleMs()]);
    const now = this.deps.now();
    const mayCut = memory && this.kept.overSince !== undefined && now - this.kept.overSince >= PATIENCE_MS ? 1 : 0;
    if (working > mayCut) this.quietSince = undefined;
    else this.quietSince ??= now;
    const quietMs = this.quietSince === undefined ? 0 : now - this.quietSince;
    return this.note(decide({ ...time, nowMs: now, working, mayCut, quietMs, busy: this.deps.busy(), idleMs, idleMinMs: s.idleMinutes * 60_000 }));
  }

  /** Logs `d` when its action or memory state differs from the last one; the reload logs its own lines. */
  private note(d: Decision): Decision {
    const action = d.memory ? `${d.action} ${d.memory}` : d.action;
    if (action !== this.lastAction && d.action !== "reload") this.deps.log(`daily reload: ${d.detail}`);
    this.lastAction = action;
    return d;
  }

  /** The notice, 20 s, a second check, then the reload if that check still says so. */
  private async countdown(d: Decision): Promise<void> {
    this.deps.log(`daily reload: due, reloading in ${COUNTDOWN_MS / 1000} s unless "${NOT_NOW}" (${d.detail})`);
    const text = `Agent Session Monitor will reload this window in ${COUNTDOWN_MS / 1000} s (${d.notice ?? `daily reload, open ${hours(this.deps.uptimeMs())} h`}).`;
    void Promise.resolve(this.deps.warn(text, NOT_NOW)).then(
      (choice) => {
        if (choice !== NOT_NOW) return;
        this.kept.snoozedUntil = this.deps.now() + SNOOZE_MS;
        this.lastAction = "snoozed";
        this.deps.log(`daily reload: not now, snoozed for ${SNOOZE_MS / 60_000} min`);
      },
      () => undefined,
    );
    await new Promise<void>((resolve) => (this.countdownTimer = setTimeout(resolve, COUNTDOWN_MS)));
    if (this.disposed) return;
    if ((await this.check()).action !== "reload" || this.disposed) return;
    await this.cover();
    const again = await this.check(); // the text tab may have taken a while
    if (again.action !== "reload" || this.disposed) return this.deps.uncover();
    await this.reload(again.detail);
  }

  /** Tells the user once; the button's reload runs through the minute check. */
  private showNotice(gb: number): void {
    this.kept.noticeShown = true;
    const { notice, button } = this.texts();
    this.deps.log(`daily reload: Claude Code tabs at ${gb.toFixed(1)} GB, close to the size at which they turn grey: notice shown`);
    void Promise.resolve(this.deps.warn(notice(gb.toFixed(1)), button)).then(
      (choice) => {
        if (choice !== button) return;
        this.deps.log("daily reload: reload button pressed");
        this.kept.asked = true;
        void this.tick(); // a check already running acts on it at its end, a build that took over at its next one
      },
      () => undefined,
    );
  }

  /** The reload the user asked for: at once, whatever works or types; only a tab automation is not cut off. */
  private async reloadAsked(): Promise<void> {
    if (this.deps.busy() || this.disposed) return;
    await this.cover();
    const working = await this.deps.working();
    if (this.deps.busy() || this.disposed) return this.deps.uncover(); // the next check tries again
    this.kept.asked = false;
    await this.reload(`asked for, ${working} working`);
  }

  private texts(): (typeof TEXTS)["en" | "tr"] {
    return TEXTS[this.deps.settings().turkish ? "tr" : "en"];
  }

  /** The text tab in front of the Claude Code tabs; without it the window reloads all the same, only its memory may stay. */
  private async cover(): Promise<void> {
    const put = async (): Promise<string | undefined> => void (await this.deps.cover(this.deps.settings().turkish));
    const missing = await withTimeout(put, COVER_WAIT_MS, `not there after ${COVER_WAIT_MS / 1000} s`).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (missing) this.deps.log(`daily reload: no text tab in front, the memory may stay (${missing})`);
  }

  private async reload(why: string): Promise<void> {
    this.deps.log(`daily reload: reloading window (${why})`);
    try {
      await this.deps.reload();
    } finally {
      // Still here: the reload did not happen (a dialog was cancelled, say). The next try is an hour away, not a minute.
      this.kept.snoozedUntil = this.deps.now() + SNOOZE_MS;
      this.countdownTimer = setTimeout(() => this.deps.uncover(), COUNTDOWN_MS); // not at once: the window may be on its way out
    }
  }
}

/** A finite number of at least `min`, else `def`. */
function num(v: unknown, def: number, min: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(min, v) : def;
}

/** Reads the settings each check, so a change applies within a minute without a restart. */
export function readReloadSettings(get: (key: string) => unknown): ReloadSettings {
  return {
    enabled: get("dailyReload") === true,
    afterHours: num(get("dailyReloadAfterHours"), DEFAULTS.afterHours, 0.01),
    idleMinutes: num(get("dailyReloadIdleMinutes"), DEFAULTS.idleMinutes, 0),
    memoryGb: num(get("dailyReloadMemoryGB"), DEFAULTS.memoryGb, 0),
    turkish: get("closingStatusMarkers") === true,
  };
}

/** Starts the minute check; it stops with the extension. */
export function activateDailyReload(ctx: vscode.ExtensionContext, deps: DailyReloadDeps): DailyReloader {
  const reloader = new DailyReloader({
    ...deps,
    settings: () => {
      const c = vscode.workspace.getConfiguration("claudeSessionMonitor");
      return readReloadSettings((key) => c.get<unknown>(key));
    },
    uptimeMs: () => process.uptime() * 1000,
    now: () => Date.now(),
    warn: (text, ...buttons) => vscode.window.showWarningMessage(text, ...buttons),
    reload: () => vscode.commands.executeCommand(RELOAD_COMMAND),
  });
  reloader.start();
  ctx.subscriptions.push(reloader);
  return reloader;
}
