/**
 * Commands arriving from the relay run through the same actions as the panel,
 * minus every prompt: a session without a tab here fails instead of asking.
 * kill skips the modal: the remote request is the confirmation, the pid is still
 * re-verified. resumeAll keeps its own modal before any unattended typing.
 */
import * as vscode from "vscode";
import { submitAnswer } from "../answers";
import { sweepCovers } from "../autoResume";
import { MONITOR_DIR, pidAlive } from "../core";
import { interruptTurn } from "../interruptTurn";
import { NO_TAB_MESSAGE } from "../kernel/editorTabs";
import type { Kernel } from "../kernel/features";
import type { SessionTerminals } from "../kernel/sessionTerminals";
import { sendToSession } from "../peerSend";
import { cockpitSendRefusal } from "../providers/cockpit";
import type { SessionView } from "../providers/types";
import { deliverText, type CommandOutcome, type FleetCommand } from "../remoteBridge";
import { TIMED_OUT, type Executor } from "../remoteForward";
import { startNewSession } from "../remoteNewSession";
import { startNewTab } from "../remoteNewTab";
import { groupOf, truncate } from "../view";
import type { remoteFolders } from "./remoteFolders";
import type { remoteTyping } from "./remoteTyping";

export interface RemoteCommandDeps {
  rows(): readonly SessionView[]; // this Mac's sessions
  terminals: SessionTerminals;
  claudeBinary(): Promise<string | undefined>; // the claude executable's absolute path
  resumeInBackground(v: SessionView): string | undefined; // opens the session's resume terminal without showing it; why not
  refresh(): void;
  switchAccount(account: string): Promise<CommandOutcome>;
  autoResume: {
    set(v: SessionView, on: boolean): Promise<void>; // one session in or out of the sweep
    sweepAt(): number; // when the sweep runs (epoch ms), 0: not scheduled
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function remoteCommands(
  kernel: Kernel,
  deps: RemoteCommandDeps,
  folders: ReturnType<typeof remoteFolders>,
  typing: ReturnType<typeof remoteTyping>,
): Executor {
  /**
   * Runs a remote command; once `signal` aborts (its 60 s are up, at `deadline`) nothing more is written,
   * typed, opened or killed, and typing or an inbox send does not start with less than 10 s left.
   */
  return async function execute(cmd: FleetCommand, signal: AbortSignal, deadline: number): Promise<CommandOutcome> {
    const find = () => (cmd.sessionId ? deps.rows().find((v) => v.sessionId === cmd.sessionId) : undefined);
    switch (cmd.type) {
      case "resume": {
        const v = find();
        if (!v) return { ok: false, message: `unknown session ${cmd.sessionId}` };
        if (v.runsOn) return { ok: false, message: `the session runs on ${v.runsOn}` };
        if (!v.capabilities.resume) return { ok: false, message: "this provider cannot resume the session" };
        // An open session gets the word "resume" written into its own terminal
        // (no tab switch, no focus change), the live terminal this window resumed
        // it in included. Only a session with no terminal is reopened, in the
        // background, so the user keeps working where they are.
        const written = await typing.sendToSessionTerminal(v, "resume", signal);
        if (written.ok) return { ok: true, message: `"resume" written into the open session "${truncate(v.title, 40)}"` };
        if (!written.skip) return { ok: false, message: `"resume" could not be written into the session's terminal: ${written.reason}` };
        if (v.pid && pidAlive(v.pid)) {
          // The session is running somewhere without a terminal we can address
          // (the Claude Code extension's own tab): a second `claude --resume`
          // would duplicate it, so type into the tab, only under the keystroke rules.
          const typed = await typing.typeIntoSession(v, "resume", signal, deadline);
          if (typed.ok) return { ok: true, message: `"resume" typed into the running session "${truncate(v.title, 40)}"` };
          if (typed.reason === NO_TAB_MESSAGE) return { ok: false, message: NO_TAB_MESSAGE };
          return {
            ok: false,
            message: `session is running but "resume" could not be delivered: ${typed.reason}${typed.detail ? ` (${typed.detail})` : ""}`,
          };
        }
        // An exited session is reopened by the claude executable's absolute path only.
        if (v.provider === "claude" && !(await deps.claudeBinary())) {
          return { ok: false, message: "claude executable not found on this Mac; remote resume refused" };
        }
        if (signal.aborted) return { ok: false, message: TIMED_OUT };
        const refused = deps.resumeInBackground(v);
        if (refused) return { ok: false, message: refused };
        return { ok: true, message: `resume terminal opened in the background for "${truncate(v.title, 40)}"` };
      }
      case "kill": {
        const v = find();
        // No hook pid: the live terminal this window resumed the session in runs claude itself.
        const term = v && !v.pid && v.provider === "claude" ? deps.terminals.resumed.liveTerminalFor(v.sessionId) : undefined;
        const pid = term
          ? await Promise.resolve(term.processId).then(undefined, () => undefined)
          : v?.capabilities.kill
            ? v.pid
            : undefined;
        if (!v || !pid) return { ok: false, message: "no process id known for this session" };
        if (!(await deps.terminals.verifyKillTarget(v, pid))) return { ok: false, message: "the recorded process has exited or no longer matches" };
        if (signal.aborted) return { ok: false, message: TIMED_OUT };
        try {
          process.kill(pid, "SIGTERM");
        } catch (e) {
          return { ok: false, message: "kill failed: " + String(e) };
        }
        deps.refresh();
        return { ok: true, message: `sent SIGTERM to pid ${pid}` };
      }
      case "resumeAll":
        await vscode.commands.executeCommand("claudeSessionMonitor.resumeAll");
        return {
          ok: true,
          message: kernel.host.configuration().get<boolean>("resumeAutoType", true)
            ? "resume sweep requested; it starts at once if nobody has used this machine's keyboard or mouse for 20 s, else after the confirmation on it"
            : "resume sweep started",
        };
      case "switchAccount":
        return cmd.account ? deps.switchAccount(cmd.account) : { ok: false, message: "account is required" };
      case "newSession": {
        // A new Claude Code tab in this window when it can (remoteNewTab.ts), else a new claude in a
        // background terminal of this window, registered like a resume.
        const tabBlocked = typing.newTabBlocker(cmd);
        if (tabBlocked === undefined) return startNewTab(cmd, typing.newTabDeps(signal));
        kernel.log(`remote newSession: terminal, not a tab: ${tabBlocked}`);
        return startNewSession(cmd, {
          allowed: () => folders.allowed(true),
          claudeBinary: deps.claudeBinary,
          open: (spec) => vscode.window.createTerminal(spec),
          register: (id, term) => deps.terminals.resumed.register(id, term),
          monitorDir: MONITOR_DIR,
          sleep,
        });
      }
      case "answer": {
        // An AskUserQuestion answer from the phone, handed to the waiting PermissionRequest hook (answers.ts).
        return submitAnswer(cmd, { nowSec: Date.now() / 1000, askPending: !!find()?.askPending });
      }
      case "autoResume": {
        // One limited session in or out of the auto-resume sweep (autoResume.ts).
        const v = find();
        if (!v) return { ok: false, message: `unknown session ${cmd.sessionId}` };
        if (v.provider !== "claude") return { ok: false, message: "auto-resume is supported for Claude sessions only" };
        if (typeof cmd.enabled !== "boolean") return { ok: false, message: "enabled (true or false) is required" };
        if (groupOf(v) !== "limited") return { ok: false, message: "the session is not stopped by a limit" };
        if (v.runsOn) return { ok: false, message: `the session runs on ${v.runsOn}, under the limit of the account there` };
        if (!sweepCovers(v)) return { ok: false, message: `auto-resume runs after the 5-hour reset; this session is stopped by the ${v.sub}` };
        await deps.autoResume.set(v, cmd.enabled);
        const sweepAt = deps.autoResume.sweepAt();
        const when = cmd.enabled && sweepAt ? `; the resume sweep runs at ${new Date(sweepAt).toLocaleTimeString()}` : "";
        return { ok: true, message: `auto-resume ${cmd.enabled ? "on" : "off"} for "${truncate(v.title, 40)}"${when}` };
      }
      case "interrupt":
      case "send": {
        const text = cmd.text ?? "";
        const stop = cmd.type === "interrupt" && cmd.text == null;
        if (!cmd.sessionId || typeof text !== "string" || (!text && !stop)) {
          return { ok: false, message: "sessionId and text are required" };
        }
        // Only a session in the local list is a target; the inbox gets its pid too,
        // so a session id prefix can never reach another session.
        const v = find();
        if (!v) return { ok: false, message: "session not found" };
        if (v.provider !== "claude") return { ok: false, message: `${cmd.type} is supported for Claude sessions only` };
        const hostedRefusal = cockpitSendRefusal(v);
        if (hostedRefusal) return { ok: false, message: hostedRefusal };
        if (cmd.type === "interrupt") return interruptTurn(v, cmd.text, signal, deadline);
        return deliverText({
          text,
          terminal: () => typing.sendToSessionTerminal(v, text, signal),
          typed: () => typing.typeIntoSession(v, text, signal, deadline),
          uds: (line) => sendToSession({ pid: v.pid, sessionId: v.sessionId, text: line, timeoutMs: 5000, waitTranscriptMs: 15_000, signal }),
          signal,
          deadline,
        });
      }
      default:
        return { ok: false, message: `unknown command type ${cmd.type}` };
    }
  }
}
