/**
 * Showing a session: its tab or terminal in this window, else a tab of its own when it
 * runs nowhere, else what the user picks. Also its transcript and its resume terminal.
 */
import * as os from "os";
import * as vscode from "vscode";
import { resolveClaudeBinary } from "../claudeBinary";
import { MONITOR_DIR, pidAlive } from "../core";
import { focusTab, matchCandidates } from "../kernel/editorTabs";
import type { Kernel } from "../kernel/features";
import { writePrivateTextAtomic } from "../kernel/privateFiles";
import type { SessionTerminals, TerminalTrace } from "../kernel/sessionTerminals";
import { moveHere, startedIn, whereabouts, type Whereabouts } from "../openHere";
import { focusIfCockpit } from "../providers/cockpit";
import { defaultCapabilities, providerLabel, sessionKey, type AgentProvider, type SessionView } from "../providers/types";
import { runTool } from "../remote";
import { labelsMatch, truncate } from "../view";
import { OPEN_COMMAND, ownSessions, readLiveSessions, readParentPids } from "../wakeTabs";

export interface SessionOpener {
  jumpToSession(v: SessionView): Promise<void>;
  promptRunsOnOtherMac(v: SessionView): Promise<void>;
  resumeInTerminal(arg: SessionView, opts?: { show?: boolean }): void;
  openTranscript(arg?: SessionView): void;
  claudeBinary: Promise<string | undefined>; // the claude CLI's absolute path
}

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
function locateSession(v: SessionView): Whereabouts {
  return whereabouts(v.sessionId, readLiveSessions(), !!v.pid && pidAlive(v.pid) !== false);
}

/** The session was started in this window's folder, so Claude Code can open it in a tab here. */
function opensInTab(v: SessionView): boolean {
  return startedIn(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, v.transcriptPath);
}

function openInTab(v: SessionView): Thenable<unknown> {
  return vscode.commands.executeCommand(OPEN_COMMAND, v.sessionId, undefined, undefined, undefined, undefined, { programmatic: true });
}

export function sessionOpener(kernel: Kernel, deps: { terminals: SessionTerminals }): SessionOpener {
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

  /**
   * Show a Claude session whose `claude` process this window's Claude Code started (a
   * child of this extension host, wakeTabs.ts ownSessions) through Claude Code, which
   * knows the tab that hosts it: a session without an ai-title keeps its first prompt
   * as tab label while its row shows the newest prompt, and several tabs can share a
   * label. False when the session runs elsewhere or Claude Code could not show it.
   */
  async function showHostedSession(v: SessionView, dbg: Record<string, unknown>): Promise<boolean> {
    if (v.provider !== "claude") return false;
    const live = readLiveSessions().filter((s) => s.sessionId === v.sessionId);
    if (live.length === 0) return false;
    const parents = await readParentPids();
    if (!parents || ownSessions(live, parents, process.pid).length === 0) return false;
    try {
      await vscode.commands.executeCommand(OPEN_COMMAND, v.sessionId, undefined, undefined, undefined, undefined, { programmatic: true });
    } catch (e) {
      dbg.hostedError = String(e); // fall back to the tab labels
      return false;
    }
    dbg.action = `${OPEN_COMMAND} (session runs in this window)`;
    writeTabDebug(dbg);
    return true;
  }

  async function jumpToSession(v: SessionView): Promise<void> {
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
    const candidates = matchCandidates(v);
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
      if (await showHostedSession(v, dbg)) return;

      for (let gi = 0; gi < groups.length; gi++) {
        const tabs = groups[gi].tabs;
        const ti = tabs.findIndex((t) => t.label && candidates.some((c) => labelsMatch(t.label, c)));
        if (ti >= 0) {
          dbg.matched = { groupIndex: gi, tabIndex: ti, label: tabs[ti].label };
          dbg.action = await focusTab(gi, ti);
          writeTabDebug(dbg);
          return;
        }
      }
      // A session that runs in a terminal (a remote new session, Resume in Terminal,
      // `claude` typed in a shell) has no editor tab: show its terminal instead.
      const trace: TerminalTrace = {};
      const term = await deps.terminals.find(v, [], [], trace);
      dbg.terminalLookup = { pid: v.pid ?? null, ...trace };
      if (term) {
        term.show();
        dbg.action = `terminal: ${term.name}`;
        writeTabDebug(dbg);
        return;
      }
      if (await openClosedSession(v, dbg)) return;
      dbg.action = "no-match -> prompt";
    } catch (e) {
      dbg.error = String(e);
    }
    writeTabDebug(dbg);
    if (!dbg.matched) await promptNoTabMatch(v); // a matched tab that could not be shown is in tabs-debug.json
  }

  /** Open a Claude session that runs nowhere in a tab of this window; false when it runs, or cannot open in a tab here. */
  async function openClosedSession(v: SessionView, dbg: Record<string, unknown>): Promise<boolean> {
    if (v.provider !== "claude" || !opensInTab(v) || locateSession(v).kind !== "closed") return false;
    try {
      await openInTab(v);
    } catch (e) {
      dbg.closedError = String(e); // fall back to the prompt
      return false;
    }
    dbg.action = `${OPEN_COMMAND} (session ran nowhere)`;
    writeTabDebug(dbg);
    return true;
  }

  /**
   * The clicked session runs in another window or terminal of this computer: offer to
   * move an idle or waiting one here (openHere.ts). Resume in Terminal is not offered,
   * it would start a second process on the session.
   */
  async function promptRunsElsewhere(v: SessionView, at: Exclude<Whereabouts, { kind: "closed" }>): Promise<void> {
    const name = `Session "${truncate(v.title, 60)}"`;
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
        open: async () => (opensInTab(v) ? openInTab(v) : resumeInTerminal(v)),
        sleep,
      });
    } catch (e) {
      failed = String(e);
    }
    log(`open here ${v.sessionId.slice(0, 8)}: ${failed ?? "moved to this window"}`);
    if (failed) vscode.window.showWarningMessage(`${name} was not opened here: ${failed}.`);
  }

  /** A click on a row of the other Mac: its tab is in a window connected to that Mac. */
  async function promptRunsOnOtherMac(v: SessionView): Promise<void> {
    const choice = await vscode.window.showInformationMessage(`"${truncate(v.title, 60)}" runs on ${v.machine}, in the VS Code window of that Mac.`, "Switch Window");
    if (choice === "Switch Window") await vscode.commands.executeCommand("workbench.action.switchWindow");
  }

  /** What the buttons shared by both prompts do. */
  async function runSessionChoice(v: SessionView, choice: string | undefined): Promise<void> {
    if (choice === "Open Transcript") {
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
        : ["Open Transcript", "Resume in Terminal", "Copy ID"];
    const choice = await vscode.window.showInformationMessage(
      `Session "${truncate(v.title, 60)}" has no open tab or terminal in this window.`,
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

  function resumeInTerminal(arg: SessionView, opts: { show?: boolean } = {}): void {
    const v = asView(arg);
    if (!v || !v.capabilities.resume) {
      vscode.window.showWarningMessage("This provider cannot resume the selected session.");
      return;
    }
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

  return { jumpToSession, promptRunsOnOtherMac, resumeInTerminal, openTranscript, claudeBinary };
}
