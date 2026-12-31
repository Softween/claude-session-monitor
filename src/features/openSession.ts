/**
 * Showing a session: its tab or terminal in this window, else a tab of its own when it
 * runs nowhere, else what the user picks. Also its transcript and its resume terminal.
 */
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { resolveClaudeBinary } from "../claudeBinary";
import { ClickCheck, type ClickCounts, type FrontTab } from "../clickCheck";
import { MONITOR_DIR, pidAlive } from "../core";
import type { TabSessions } from "../editorRecord";
import { claudeTabs, focusTab, isClaudePanelTab, matchCandidates, type ClaudeTab } from "../kernel/editorTabs";
import type { Kernel } from "../kernel/features";
import { writePrivateTextAtomic } from "../kernel/privateFiles";
import type { SessionTerminals, TerminalTrace } from "../kernel/sessionTerminals";
import { moveHere, startedIn, whereabouts, type Whereabouts } from "../openHere";
import { focusIfCockpit } from "../providers/cockpit";
import { defaultCapabilities, providerLabel, sessionKey, type AgentProvider, type SessionView } from "../providers/types";
import { runTool } from "../remote";
import { livesOn, onItsWay, openFromMac, readHolds, type Failure, type Hold } from "../remoteTabs";
import { labelsMatch, labelsMatchStrict, plainText, truncate } from "../view";
import { OPEN_COMMAND, findTranscript, ownSessions, readLiveSessions, readParentPids, type LiveSession } from "../wakeTabs";

/** What a click on a row shows. */
export type Target =
  | { kind: "cockpit" } // its row in the Cockpit panel
  | { kind: "process" } // the tab Claude Code runs it in
  | { kind: "tab"; tab: vscode.Tab; by: "record" | "name" } // that tab: recorded for the session, or only named like it
  | { kind: "terminal"; terminal: vscode.Terminal }
  | { kind: "closed" } // it runs nowhere: a tab of its own opens
  | { kind: "elsewhere" } // it runs in another window: the user is asked whether to move it here
  | { kind: "away" } // a row of another Mac: a tab here is opened for it, its process stays there
  | { kind: "ask" }; // nothing here can show it: the user is asked what to do

/** The running sessions and, once asked for, the parent of every process. */
export interface MachineLook {
  live: LiveSession[];
  holds(): ReadonlyMap<string, Hold>;
  parents(): ReturnType<typeof readParentPids>;
}

export function machineLook(): MachineLook {
  let parents: ReturnType<typeof readParentPids> | undefined;
  let holds: ReadonlyMap<string, Hold> | undefined;
  return { live: readLiveSessions(), holds: () => (holds ??= readHolds()), parents: () => (parents ??= readParentPids()) };
}

export interface LocateOptions {
  machine?: MachineLook; // the row check takes one for all rows
  notByProcess?: boolean; // Claude Code could not show the tab it runs the session in
  trace?: TerminalTrace;
}

export interface OpenerDeps {
  terminals: SessionTerminals;
  tabSessions: TabSessions<vscode.Tab>;
  held(): ReadonlyMap<string, ClaudeTab>; // the tab the list counted for each session (sessions.ts)
  listedOn(key: string): string | undefined; // the other Mac whose list has that session right now
}

export interface ResumeOptions {
  show?: boolean;
  moved?: boolean; // its process on this Mac was just stopped for it, so this is where it lives
}

export interface SessionOpener {
  locate(v: SessionView, opts?: LocateOptions): Promise<Target>;
  clicks: Readonly<ClickCounts>; // since this window started
  jumpToSession(v: SessionView): Promise<void>;
  resumeInTerminal(arg: SessionView, opts?: ResumeOptions): string | undefined; // why not
  openTranscript(arg?: SessionView): void;
  claudeBinary: Promise<string | undefined>; // the claude CLI's absolute path
}

export const nameOf = (v: SessionView): string => `"${truncate(plainText(v.title), 60)}"`; // in a message
const SWITCH_WINDOW = "Switch Window";
const OPEN_NOW = "Open Now";
const TRY_AGAIN = "Try Again";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Normalize a command argument to a SessionView (undefined when absent/foreign). */
export function asView(arg?: SessionView): SessionView | undefined {
  if (!arg || typeof arg.sessionId !== "string" || !arg.sessionId.trim()) return undefined;
  const provider: AgentProvider = arg.provider === "codex" ? "codex" : "claude";
  return {
    ...arg,
    provider,
    key: typeof arg.key === "string" && arg.key ? arg.key : sessionKey(provider, arg.sessionId),
    capabilities: {
      ...defaultCapabilities(provider),
      ...(arg.capabilities ?? {}),
    },
  };
}

function writeTabDebug(dbg: unknown): void {
  try {
    writePrivateTextAtomic(MONITOR_DIR + "/tabs-debug.json", JSON.stringify(dbg, null, 2));
  } catch {
    /* ignore */
  }
}

/** Where a Claude session runs now (openHere.ts). */
function locateSession(v: SessionView, { live, holds }: Pick<MachineLook, "live" | "holds"> = machineLook()): Whereabouts {
  return whereabouts(v.sessionId, live, !!v.pid && pidAlive(v.pid) !== false, holds().get(v.sessionId));
}

/** The session was started in this window's folder, so Claude Code can open it in a tab here. */
function opensInTab(v: SessionView): boolean {
  return startedIn(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, v.transcriptPath);
}

function openInTab(v: SessionView): Thenable<unknown> {
  return vscode.commands.executeCommand(OPEN_COMMAND, v.sessionId, undefined, undefined, undefined, undefined, { programmatic: true });
}

export function sessionOpener(kernel: Kernel, deps: OpenerDeps): SessionOpener {
  const { log } = kernel;
  // A closed resume terminal is no longer the session's.
  kernel.ctx.subscriptions.push(vscode.window.onDidCloseTerminal((t) => deps.terminals.resumed.forget(t)));
  // Resolved once per activation (claudeBinary.ts); the remote path waits for it, refuses to resume without it and
  // never runs a bare `claude`. Observer mode skips the `which` process.
  let claudePath: string | undefined;
  const which = (): Promise<string | null> => (kernel.allowed("remoteBridge") ? runTool("which", ["claude"], 3000) : Promise.resolve(null));
  const claudeBinary = resolveClaudeBinary({ which, home: os.homedir() }).then((p) => {
    claudePath = p;
    if (!p) {
      log(
        "claude executable not found (which claude, ~/.claude/local/claude, /opt/homebrew/bin/claude, /usr/local/bin/claude): remote resume of exited sessions is refused",
      );
    }
    return p;
  });

  const opening = new Map<string, number>(); // sessions of another Mac on their way into a tab here, since when
  let over = false; // this build no longer runs the window
  kernel.ctx.subscriptions.push({ dispose: () => void (over = true) });
  const sidOf = (tab: unknown): string | undefined => (over ? undefined : claudeTabs(deps.tabSessions).find((t) => t.tab === tab)?.sid);
  const startedMs = (sid: string): number | undefined => {
    const file = findTranscript(sid);
    return file ? fs.statSync(file, { throwIfNoEntry: false })?.birthtimeMs : undefined;
  };
  const clicks = new ClickCheck({ sidOf, startedMs, sleep, now: () => Date.now(), log });
  /** The tab in front, for a click on `v`. */
  function frontTab(v: SessionView): FrontTab | undefined {
    const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
    if (over || !tab) return undefined;
    const claude = isClaudePanelTab(tab);
    return { tab, claude, sid: claude ? sidOf(tab) : undefined, named: claude && matchCandidates(v).some((c) => labelsMatch(tab.label, c)) };
  }

  /** The session's `claude` process is a child of this extension host (wakeTabs.ts ownSessions): this window's Claude Code started it. */
  async function runsHere(v: SessionView, machine: MachineLook): Promise<boolean> {
    const live = v.provider === "claude" ? machine.live.filter((s) => s.sessionId === v.sessionId) : [];
    if (live.length === 0) return false;
    const parents = await machine.parents();
    return !!parents && ownSessions(live, parents, process.pid).length > 0;
  }

  /**
   * The session's tab: the one VS Code recorded for it, else the one the list counted for it, else one that carries its
   * name and is not known to hold another session.
   */
  function tabOf(v: SessionView): Extract<Target, { kind: "tab" }> | undefined {
    const known = claudeTabs(deps.tabSessions);
    const own = known.find((t) => t.sid === v.sessionId);
    if (own) return { kind: "tab", tab: own.tab, by: "record" };
    const held = deps.held();
    const mine = held.get(v.sessionId)?.tab;
    if (mine && known.some((t) => t.tab === mine && t.sid === undefined)) return { kind: "tab", tab: mine, by: "name" };
    const others = new Set([
      ...known.filter((t) => t.sid !== undefined).map((t) => t.tab),
      ...[...held].filter(([sid]) => sid !== v.sessionId).map(([, t]) => t.tab),
    ]);
    const free = vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter((t) => t.label && !others.has(t)));
    for (const match of [labelsMatchStrict, labelsMatch]) {
      const tab = free.find((t) => matchCandidates(v).some((c) => match(t.label, c)));
      if (tab) return { kind: "tab", tab, by: "name" };
    }
    return undefined;
  }

  /** It is on its way here and has no tab yet. One from before the move counts only once the owner file is there: until then a start from it would run here. */
  const underWay = (v: SessionView): boolean => opening.has(v.key) && !(livesOn(v.sessionId) && claudeTabs(deps.tabSessions).some((t) => t.sid === v.sessionId));
  function noteUnderWay(v: SessionView): void {
    const min = Math.floor((Date.now() - (opening.get(v.key) ?? Date.now())) / 60_000);
    vscode.window.setStatusBarMessage(`${nameOf(v)} is still on its way to this window${min ? `, for ${min} min now` : ""}…`, 5000);
  }

  /** Where a click on `v` leads, showing nothing: the click goes there, and the row check (rowCheck.ts) asks the same for every row. */
  async function locate(v: SessionView, opts: LocateOptions = {}): Promise<Target> {
    if (v.machine && (!opening.has(v.key) || underWay(v))) return { kind: "away" };
    if (v.host === "cockpit") return { kind: "cockpit" };
    const machine = opts.machine ?? machineLook();
    if (!opts.notByProcess && (await runsHere(v, machine))) return { kind: "process" };
    const tab = tabOf(v);
    if (tab) return tab;
    const terminal = await deps.terminals.find(v, [], [], opts.trace, opts.machine?.parents);
    if (terminal) return { kind: "terminal", terminal };
    if (v.provider !== "claude") return { kind: "ask" };
    if (locateSession(v, machine).kind !== "closed") return { kind: "elsewhere" };
    return { kind: opensInTab(v) ? "closed" : "ask" };
  }

  async function jumpToSession(v: SessionView): Promise<void> {
    if (underWay(v)) return noteUnderWay(v);
    // A session the Cockpit panel hosts has no Claude Code tab: only the panel shows it (providers/cockpit.ts).
    if (await focusIfCockpit(v, { warn: (m) => void vscode.window.showWarningMessage(m), log: (m) => log(m, "cockpit") })) return;
    const dbg: any = {
      ts: new Date().toISOString(),
      provider: v.provider,
      title: v.title,
      groups: [],
      matched: null,
      action: null,
      error: null,
    };
    const before = frontTab(v);
    const shown = (action: string): void => {
      dbg.action = action;
      writeTabDebug(dbg);
      if (v.provider === "claude" && before?.sid !== v.sessionId) void clicks.watch(v.sessionId, before, () => frontTab(v));
    };
    try {
      const groups = vscode.window.tabGroups.all;
      groups.forEach((g, gi) => {
        dbg.groups.push({
          groupIndex: gi,
          active: g.isActive,
          tabs: g.tabs.map((t, ti) => ({
            i: ti,
            label: t.label,
            active: t.isActive,
            kind: (t.input && (t.input as any).constructor && (t.input as any).constructor.name) || typeof t.input,
          })),
        });
      });
      const trace: TerminalTrace = {};
      let target = await locate(v, { trace });
      if (target.kind === "process") {
        // Claude Code knows the tab that hosts a session it started, also while VS Code's record does not name it yet.
        try {
          await openInTab(v);
          return shown(`${OPEN_COMMAND} (session runs in this window)`);
        } catch (e) {
          dbg.hostedError = String(e);
          target = await locate(v, { trace, notByProcess: true });
        }
      }
      if (target.kind === "tab") {
        const { tab, by } = target;
        const gi = groups.findIndex((g) => g.tabs.includes(tab));
        const ti = groups[gi]?.tabs.indexOf(tab) ?? -1;
        dbg.matched = { groupIndex: gi, tabIndex: ti, label: tab.label, by };
        return shown(await focusTab(gi, ti));
      }
      if (target.kind === "away") {
        dbg.action = `open from ${v.machine}`;
        writeTabDebug(dbg);
        return await openAway(v);
      }
      // A session that runs in a terminal (a remote new session, Resume in Terminal,
      // `claude` typed in a shell) has no editor tab: show its terminal instead.
      dbg.terminalLookup = { pid: v.pid ?? null, ...trace };
      if (target.kind === "terminal") {
        target.terminal.show();
        dbg.action = `terminal: ${target.terminal.name}`;
        writeTabDebug(dbg);
        return;
      }
      if (target.kind === "closed") {
        if (onItsWay(v.sessionId)) return noteUnderWay(v); // another window asked for it
        try {
          await openInTab(v);
          return shown(`${OPEN_COMMAND} (session ran nowhere)`);
        } catch (e) {
          dbg.closedError = String(e); // fall back to the prompt
        }
      }
      dbg.action = "no-match -> prompt";
    } catch (e) {
      dbg.error = String(e);
    }
    writeTabDebug(dbg);
    if (!dbg.matched) await promptNoTabMatch(v); // a matched tab that could not be shown is in tabs-debug.json
  }

  /**
   * The clicked session runs in another window or terminal of this computer: offer to
   * move an idle or waiting one here (openHere.ts). Resume in Terminal is not offered,
   * it would start a second process on the session.
   */
  async function promptRunsElsewhere(v: SessionView, at: Exclude<Whereabouts, { kind: "closed" }>): Promise<void> {
    const name = `Session ${nameOf(v)}`;
    if (at.kind === "remote") {
      const text = `${name} runs on ${v.runsOn ?? at.mac} and has its tab in another window of this computer.`;
      return runSessionChoice(v, await vscode.window.showInformationMessage(text, SWITCH_WINDOW, "Open Transcript", "Copy ID"));
    }
    if (at.kind === "held") {
      const text = at.by === "asleep"
        ? `${name} is open in another window, asleep until its next message. Go on with it there, or close that tab first: two tabs would run the same conversation twice.`
        : `${name} runs here for its tab in the window of ${v.tabOn ?? "another Mac"}. Go on with it there.`;
      return runSessionChoice(v, await vscode.window.showInformationMessage(text, ...(at.by === "asleep" ? [SWITCH_WINDOW] : []), "Open Transcript", "Copy ID"));
    }
    const movable = at.kind === "movable";
    const text = !movable
      ? `${name} is working in another window or terminal. You can open it here once its turn ends.`
      : at.asking
        ? `${name} is waiting for your answer in another window or terminal. Open Here ends it there and continues it in this window; the open question closes with it, so ask Claude to repeat it.`
        : `${name} is open in another window or terminal. Open Here ends it there and continues it in this window.`;
    const choice = await vscode.window.showInformationMessage(text, ...(movable ? ["Open Here"] : []), "Open Transcript", "Copy ID");
    if (choice !== "Open Here") return runSessionChoice(v, choice);
    const killable: SessionView = { ...v, capabilities: { ...v.capabilities, kill: true } };
    let failed: string | undefined;
    try {
      failed = await moveHere({
        locate: () => locateSession(v),
        isClaude: (pid) => deps.terminals.verifyKillTarget(killable, pid),
        stop: (pid) => void process.kill(pid, "SIGTERM"),
        alive: (pid) => pidAlive(pid) !== false,
        open: async () => {
          if (opensInTab(v)) return openInTab(v);
          const refused = resumeInTerminal({ ...v, pid: undefined }, { moved: true });
          if (refused) throw new Error(refused);
        },
        sleep,
      });
    } catch (e) {
      failed = e instanceof Error ? e.message : String(e);
    }
    log(`open here ${v.sessionId.slice(0, 8)}: ${failed ?? "moved to this window"}`);
    if (failed) vscode.window.showWarningMessage(`${name} was not opened here: ${failed}.`);
  }

  /**
   * A click on a row of another Mac: its tab comes into this window (remoteTabs.ts). One at work comes by itself when it is done, or at once
   * when the user says so. Only without remote-tab, and for Codex, it has to be used in a window connected to that Mac.
   */
  async function openAway(v: SessionView, force = false): Promise<void> {
    if (opening.has(v.key) || (v.provider === "claude" && onItsWay(v.sessionId))) return noteUnderWay(v);
    const name = nameOf(v);
    let failed: Failure | undefined = { why: "", refused: false };
    if (v.provider === "claude") {
      opening.set(v.key, Date.now());
      try {
        const progress = { location: vscode.ProgressLocation.Window, title: `Opening ${name} from ${v.machine}…` };
        failed = await vscode.window.withProgress(progress, () => openFromMac(v.sessionId, v.machineId, force));
      } finally {
        opening.delete(v.key);
      }
      log(`open from ${v.machine} ${v.sessionId.slice(0, 8)}: ${failed?.why ?? "opened"}`);
    }
    if (!failed) return;
    if (!failed.why) {
      return runSessionChoice(v, await vscode.window.showInformationMessage(`${name} runs on ${v.machine}, in the VS Code window of that Mac.`, SWITCH_WINDOW));
    }
    const [text, again] = failed.refused && !force
      ? [`${name} is at work on ${v.machine} and opens here by itself when that is over (${failed.why}). Open Now ends what it does there, and an unsent message with it; it goes on here.`, OPEN_NOW]
      : [`${name} was not opened here: ${failed.why}.`, TRY_AGAIN];
    if ((await vscode.window.showInformationMessage(text, again)) === again) await openAway(v, force || again === OPEN_NOW);
  }

  /** What the buttons shared by the prompts do. */
  async function runSessionChoice(v: SessionView, choice: string | undefined): Promise<void> {
    if (choice === SWITCH_WINDOW) {
      await vscode.commands.executeCommand("workbench.action.switchWindow");
    } else if (choice === "Open Transcript") {
      openTranscript(v);
    } else if (choice === "Resume in Terminal") {
      resumeInTerminal(v);
    } else if (choice === "Copy ID") {
      await vscode.env.clipboard.writeText(v.sessionId);
      vscode.window.setStatusBarMessage(`Copied session id ${v.sessionId.slice(0, 8)}…`, 3000);
    }
  }

  /**
   * Neither an open tab nor a terminal in this window hosts this session. One that
   * runs elsewhere can be moved here; otherwise, rather than silently opening the
   * (possibly huge) transcript file, ask what to do: open it anyway, resume the
   * session in a fresh terminal, or just copy its id.
   */
  async function promptNoTabMatch(v: SessionView): Promise<void> {
    if (v.provider === "claude") {
      const at = locateSession(v);
      if (at.kind !== "closed") return promptRunsElsewhere(v, at);
    }
    let canOpenCodex = false;
    if (v.provider === "codex") {
      try {
        canOpenCodex = (await vscode.commands.getCommands(true)).includes("chatgpt.openSidebar");
      } catch {
        canOpenCodex = false;
      }
    }
    const choices =
      v.provider === "codex"
        ? [
            ...(canOpenCodex ? ["Open Codex"] : []),
            "Resume in Terminal",
            "Open Transcript",
            "Copy ID",
          ]
        : ["Open Transcript", ...(v.capabilities.resume ? ["Resume in Terminal"] : []), "Copy ID"];
    const choice = await vscode.window.showInformationMessage(
      `Session ${nameOf(v)} has no open tab or terminal in this window.`,
      ...choices,
    );
    if (choice === "Open Codex") {
      try {
        await vscode.commands.executeCommand("chatgpt.openSidebar");
      } catch {
        vscode.window.showWarningMessage(
          "The Codex sidebar command is unavailable. Resume this session in a terminal instead.",
        );
      }
    } else {
      await runSessionChoice(v, choice);
    }
  }

  function resumeInTerminal(arg: SessionView, opts: ResumeOptions = {}): string | undefined {
    const refuse = (why: string): string => (void vscode.window.showWarningMessage(why), why);
    const v = asView(arg);
    if (v?.provider === "claude") {
      // Asked now: the session can have moved since the row was drawn.
      const mac = v.runsOn ?? livesOn(v.sessionId) ?? (opts.moved ? undefined : deps.listedOn(v.key));
      if (mac) return refuse(`${nameOf(v)} runs on ${mac}. Open its tab instead: a terminal here would run the same conversation twice.`);
      const reused = !!deps.terminals.resumed.liveTerminalFor(v.sessionId);
      if (!reused && (locateSession(v).kind !== "closed" || opening.has(v.key) || onItsWay(v.sessionId))) return refuse(`${nameOf(v)} is still open in a tab or terminal: a second one would run the same conversation twice.`);
    }
    if (!v || !v.capabilities.resume) return refuse("This provider cannot resume the selected session.");
    const codexExecutable =
      kernel.host
        .configuration()
        .get<string>("codexExecutable", "codex")
        .trim() || "codex";
    // Launch the provider directly instead of composing text for the user's
    // configured terminal shell. This is safe for paths/ids containing quoting
    // characters and works consistently across POSIX shells, PowerShell and cmd.
    // A session this window already resumed keeps its live terminal: never a second process.
    const { terminal: term } = deps.terminals.resumed.openOrReuse(v.sessionId, () =>
      vscode.window.createTerminal({
        name: `${providerLabel(v.provider)} · ${truncate(v.title, 32)}`,
        cwd: v.cwd,
        shellPath: v.provider === "codex" ? codexExecutable : claudePath ?? "claude",
        shellArgs:
          v.provider === "codex"
            ? ["resume", v.sessionId]
            : ["--resume", v.sessionId],
      }),
    );
    if (opts.show !== false) term.show();
    return undefined;
  }

  function openTranscript(arg?: SessionView): void {
    const p = asView(arg)?.transcriptPath;
    if (!p) {
      vscode.window.showWarningMessage("No transcript path for this session.");
      return;
    }
    vscode.workspace.openTextDocument(vscode.Uri.file(p)).then(
      (doc) => vscode.window.showTextDocument(doc, { preview: true }),
      () => vscode.window.showWarningMessage("Could not open transcript: " + p),
    );
  }

  return { locate, clicks: clicks.counts, jumpToSession, resumeInTerminal, openTranscript, claudeBinary };
}
