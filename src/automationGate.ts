/**
 * automationGate.ts — the one gate a tab automation passes right before it shows
 * or moves a tab or types (claudeSessionMonitor.tabAutomation, on by default).
 *
 * The automations: limit-stopped tab wakes (wakeTabs.ts), continuity requests
 * (continuity.ts), the resume and command sweeps, auto-resume after a limit reset
 * and remote typing. Each goes only while tab automation and its own setting are
 * on and Claude Code passes the compatibility check: every Claude Code command the
 * automations call exists, and a tab showing a listed Claude session is a
 * `claudeVSCodePanel` webview. A Claude Code version newer than the one the
 * automations were checked against is only logged, it turns nothing off.
 *
 * A wake shows a tab whose `claude` process then starts, so wakes (continuity's
 * included) also wait while memory is tight (kern.memorystatus_vm_pressure_level at
 * warn or above, or the pulse daemon at ORANGE or RED where it is installed) and
 * once this window woke 3 tabs in 5 minutes (1 while the processor is overloaded); each such refusal backs the next try
 * off, 30 s doubling up to 2 min. Right before a wake puts the tabs back the
 * switches and Claude Code are checked again; memory is not, since a restore only
 * shows tabs that were visible before and starts no process. A configuration change that
 * turns an automation off aborts its AbortSignal: a wake's wait and restore and a
 * running sweep stop.
 *
 * No `vscode` import: runtime.ts injects the editor side (GateDeps).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FOCUS_COMMAND } from "./promptFocus";
import { labelsMatchStrict } from "./view";
import { OPEN_COMMAND } from "./wakeTabs";

export const SECTION = "claudeSessionMonitor";
export const MASTER_SETTING = "tabAutomation";

export type Automation = "wake" | "continuity" | "autoResume" | "typingSweep" | "remoteTyping";
const AUTOMATIONS: readonly Automation[] = ["wake", "continuity", "autoResume", "typingSweep", "remoteTyping"];

/** Each automation's own setting; a sweep started by hand has none. */
export const OWN_SETTING: Readonly<Record<Automation, string | undefined>> = {
  wake: "wakeDeadTabs",
  continuity: "continuityChannel",
  autoResume: "autoResumeAfterReset",
  typingSweep: undefined,
  remoteTyping: "remote.typeFallback",
};

export const CLAUDE_CODE_ID = "anthropic.claude-code";
/** Every Claude Code command a tab automation calls (the wake, typing's refocus step); the compatibility check needs each one. */
export const CLAUDE_CODE_COMMANDS: readonly string[] = [OPEN_COMMAND, FOCUS_COMMAND];
/** The webview view type of Claude Code's panel tabs (VS Code reports it with a `mainThreadWebview-` prefix). */
export const CLAUDE_PANEL_VIEW_TYPE = "claudeVSCodePanel";
/** The newest Claude Code version the automations were checked against; a newer one is logged once. */
export const CHECKED_CLAUDE_CODE = "2.1.327";

export const PRESSURE_WARN = 2; // kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical
const PULSE_HOLD: readonly string[] = ["ORANGE", "RED"];
export const PULSE_MAX_AGE_MS = 2 * 60_000;
export const WAKE_BUDGET = 3; // wakes per window...
export const BIG_WAKE_BUDGET = 10; // ...on a computer with BIG_MEMORY or more: one each 30 s, the daemon's own pace
export const BIG_MEMORY = 48 * 2 ** 30;
export const BUSY_LOAD = 8; // load per processor core from which on a window wakes one tab in 5 minutes: each start costs seconds of every core
export const BUDGET_WINDOW_MS = 5 * 60_000; // ...in any 5 minutes
export const BACKOFF_MS = 30_000; // after a refused wake, doubling with each refusal in a row...
export const BACKOFF_MAX_MS = 2 * 60_000; // ...up to 2 minutes: a refused try costs one reading of the memory, and tight memory often passes within minutes

/** What holds a wake back: an automation switched off or Claude Code incompatible (off), memory, or the spawn budget. */
export interface Hold {
  kind: "off" | "memory" | "budget";
  reason: string;
}

/** The gate as one tab-waking feature (wakeTabs.ts, continuity.ts) sees it. */
export interface WakeGate {
  /** What would hold a wake back now; nothing is counted (continuity's heartbeat). */
  hold(): Promise<Hold | undefined>;
  /** Right before a wake: hold(), and a memory or budget hold backs the next try off. */
  admit(): Promise<Hold | undefined>;
  /** The wake starts: it counts against this window's budget. */
  spend(): void;
  /** Right before a wake puts the tabs back: the switches and Claude Code (not memory or the budget: a restore starts no process). */
  beforeRestore(): Promise<Hold | undefined>;
  /** Aborted once a configuration change turns the feature or tab automation off. */
  signal(): AbortSignal;
}

export interface ClaudeCodeInfo {
  version: string;
  active: boolean; // its commands are registered only once it runs
}

/** A tab whose input has a view type (a webview or a custom editor). */
export interface TabView {
  label: string;
  viewType: string;
}

export interface GateDeps {
  log(msg: string): void;
  now(): number; // epoch ms
  masterOn(): boolean; // claudeSessionMonitor.tabAutomation
  featureOn(a: Automation): boolean; // the Claude provider and the automation's own setting
  totalMemory?(): number; // bytes; absent: WAKE_BUDGET
  loadPerCore?(): number; // the load average of the last minute
  pressureLevel(): Promise<number | undefined>; // kern.memorystatus_vm_pressure_level; undefined: unavailable
  pulseStage(): Promise<string | undefined>; // readPulseStage
  claudeCode(): ClaudeCodeInfo | undefined; // undefined: not installed
  commands(): PromiseLike<readonly string[]>; // vscode.commands.getCommands(true)
  tabViews(): TabView[]; // this window's tabs that have a view type
  claudeTitles(): string[]; // the listed Claude sessions' titles
}

/** A failed compatibility check; `loud`: logged, `notice`: shown in the panel. */
interface Miss {
  reason: string;
  loud: boolean;
  notice: boolean;
}

/** `a` is a later dotted version than `b` ("2.1.400" > "2.1.327"); anything after a "-" is ignored. */
export function newerVersion(a: string, b: string): boolean {
  const parts = (v: string): number[] => v.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** View types of the tabs that show a listed Claude session (label = its title, Claude Code's truncation included) but are no Claude Code panel. */
export function strayViewTypes(tabs: readonly TabView[], titles: readonly string[]): string[] {
  return tabs
    .filter((t) => !t.viewType.endsWith(CLAUDE_PANEL_VIEW_TYPE) && titles.some((title) => labelsMatchStrict(t.label, title)))
    .map((t) => t.viewType);
}

/** The pulse daemon's stage in its state file's text; undefined when unparsable, without a stage, or more than 2 minutes off. */
export function pulseStageOf(text: string | undefined, nowMs: number): string | undefined {
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { stage, ts } = raw as { stage?: unknown; ts?: unknown };
  if (typeof stage !== "string" || typeof ts !== "number" || !Number.isFinite(ts)) return undefined;
  return Math.abs(nowMs - ts * 1000) <= PULSE_MAX_AGE_MS ? stage : undefined;
}

/** The pulse daemon's stage where ~/.claude/bin/pulse is installed, from its state file (the CLI is never run); else undefined. */
export async function readPulseStage(nowMs: number, home: string = os.homedir()): Promise<string | undefined> {
  if (!fs.existsSync(path.join(home, ".claude", "bin", "pulse"))) return undefined;
  const text = await fs.promises.readFile(path.join(home, ".claude", "state", "pulse", "state.json"), "utf8").catch(() => undefined);
  return pulseStageOf(text, nowMs);
}

export class AutomationGate {
  private readonly controllers = new Map<Automation, AbortController>();
  private commandMiss: Miss | undefined = { reason: "Claude Code is not checked yet", loud: false, notice: false };
  private recheck = false; // the next consult checks again: Claude Code had not started, or its command list could not be read
  private checking: Promise<void> | undefined;
  private logged: string | undefined; // the last compatibility result logged (undefined: compatible)
  private warnedVersion: string | undefined;
  private wakes: number[] = []; // wakes started in the budget window (epoch ms)
  private refusals = 0; // wakes refused in a row
  private backoff: { until: number; hold: Hold } | undefined;

  constructor(private readonly deps: GateDeps) {}

  /** Why automation `a` may not show, move or type now, or undefined. */
  blocker(a: Automation): string | undefined {
    return this.offReason(a) ?? this.compat()?.reason;
  }

  /** The panel notice while tab automation is on but Claude Code fails the compatibility check, else undefined. */
  notice(): string | undefined {
    const miss = this.compat();
    return miss?.notice && this.deps.masterOn() ? `tab automation off: ${miss.reason}` : undefined;
  }

  /** Check Claude Code's commands and version: at activation and whenever the installed extensions change. */
  checkCompat(): Promise<void> {
    this.checking ??= this.runCheck().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /** The AbortSignal of `a`'s work in progress: aborted once a configuration change turns `a` or tab automation off. */
  signal(a: Automation): AbortSignal {
    let c = this.controllers.get(a);
    if (!c) {
      c = new AbortController();
      this.controllers.set(a, c);
    }
    return c.signal;
  }

  /** onDidChangeConfiguration (`affects`: its affectsConfiguration): aborts the work in progress of every automation the change turned off. */
  configChanged(affects: (setting: string) => boolean): void {
    const general = affects(`${SECTION}.${MASTER_SETTING}`) || affects(`${SECTION}.enableClaude`);
    for (const a of AUTOMATIONS) {
      const own = OWN_SETTING[a];
      if (!general && !(own !== undefined && affects(`${SECTION}.${own}`))) continue;
      const why = this.offReason(a);
      const c = this.controllers.get(a);
      if (why === undefined || !c) continue;
      this.controllers.delete(a);
      c.abort(why);
      this.deps.log(`gate: ${a} turned off (${why}), its work in progress is cancelled`);
    }
  }

  /** The gate as `a`'s tab wakes see it. */
  wakeGate(a: "wake" | "continuity"): WakeGate {
    return {
      hold: () => this.wakeHold(a),
      admit: () => this.admit(a),
      spend: () => this.spend(),
      beforeRestore: () => this.restoreHold(a),
      signal: () => this.signal(a),
    };
  }

  private offReason(a: Automation): string | undefined {
    if (!this.deps.masterOn()) return "tab automation is off";
    if (!this.deps.featureOn(a)) return `${OWN_SETTING[a] ?? "the Claude provider"} is off`;
    return undefined;
  }

  private async runCheck(): Promise<void> {
    const cc = this.deps.claudeCode();
    this.recheck = cc !== undefined && !cc.active;
    if (cc && cc.version !== this.warnedVersion && newerVersion(cc.version, CHECKED_CLAUDE_CODE)) {
      this.warnedVersion = cc.version;
      this.deps.log(`compat: Claude Code ${cc.version} is newer than ${CHECKED_CLAUDE_CODE}, the newest version the tab automations were checked against`);
    }
    if (!cc) this.commandMiss = { reason: "the Claude Code extension is not installed", loud: true, notice: false };
    else if (!cc.active) this.commandMiss = { reason: "Claude Code has not started yet", loud: false, notice: false };
    else {
      const ids = await Promise.resolve(this.deps.commands()).catch(() => undefined);
      this.recheck = ids === undefined;
      const missing = CLAUDE_CODE_COMMANDS.filter((id) => !ids?.includes(id));
      this.commandMiss = !ids
        ? { reason: "the command list could not be read", loud: true, notice: false }
        : missing.length
          ? { reason: `Claude Code ${cc.version} has no ${missing.join(" or ")} command`, loud: true, notice: true }
          : undefined;
    }
    this.compat(); // logs a change
  }

  /** The compatibility result now (the tab half is read each time); a change of a loud result is logged once. */
  private compat(): Miss | undefined {
    if (this.recheck && this.deps.claudeCode()?.active) void this.checkCompat();
    const stray = this.commandMiss ? [] : strayViewTypes(this.deps.tabViews(), this.deps.claudeTitles());
    const miss =
      this.commandMiss ??
      (stray.length ? { reason: `a Claude session's tab has view type ${stray[0]}, not ${CLAUDE_PANEL_VIEW_TYPE}`, loud: true, notice: true } : undefined);
    if ((!miss || miss.loud) && miss?.reason !== this.logged) {
      this.logged = miss?.reason;
      this.deps.log(miss ? `compat: tab automation off: ${miss.reason}` : "compat: Claude Code passed the check, tab automation on");
    }
    return miss;
  }

  private async wakeHold(a: Automation): Promise<Hold | undefined> {
    const off = this.blocker(a);
    if (off) return { kind: "off", reason: off };
    if (this.backoff && this.deps.now() < this.backoff.until) return this.backoff.hold;
    const memory = await this.memoryReason();
    if (memory) return { kind: "memory", reason: memory };
    const load = this.deps.loadPerCore?.() ?? 0;
    const budget = load >= BUSY_LOAD ? 1 : (this.deps.totalMemory?.() ?? 0) >= BIG_MEMORY ? BIG_WAKE_BUDGET : WAKE_BUDGET;
    const wakes = budget === 1 ? `1 wake in 5 min at load ${Math.round(load)} per core` : `${budget} wakes in 5 min`;
    return this.recentWakes().length >= budget ? { kind: "budget", reason: wakes } : undefined;
  }

  private async admit(a: Automation): Promise<Hold | undefined> {
    const backingOff = this.backoff !== undefined && this.deps.now() < this.backoff.until;
    const h = await this.wakeHold(a);
    if (h && h.kind !== "off" && !backingOff) {
      this.refusals++;
      const ms = Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (this.refusals - 1));
      this.backoff = { until: this.deps.now() + ms, hold: h };
      this.deps.log(`gate: ${a} held back (${h.reason}), next try in ${ms / 1000} s`);
    }
    return h;
  }

  private spend(): void {
    this.wakes = [...this.recentWakes(), this.deps.now()];
    this.refusals = 0;
    this.backoff = undefined;
  }

  private recentWakes(): number[] {
    const now = this.deps.now();
    return this.wakes.filter((t) => now - t < BUDGET_WINDOW_MS);
  }

  private async restoreHold(a: Automation): Promise<Hold | undefined> {
    const off = this.blocker(a);
    return off ? { kind: "off", reason: off } : undefined;
  }

  private async memoryReason(): Promise<string | undefined> {
    const level = await this.deps.pressureLevel();
    if (level !== undefined && level >= PRESSURE_WARN) return `memory pressure ${level}`;
    const stage = await this.deps.pulseStage();
    return stage !== undefined && PULSE_HOLD.includes(stage) ? `pulse ${stage}` : undefined;
  }
}
