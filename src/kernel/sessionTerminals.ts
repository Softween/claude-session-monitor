/**
 * The terminals and processes behind a session: the terminal that hosts it, the
 * ones this window resumed it in, and whether a pid is still the session's.
 */
import { execFile } from "child_process";
import * as vscode from "vscode";
import type { SessionView } from "../providers/types";
import { PS, runTool } from "../remote";
import { ResumeRegistry, isClaudeCliCommand, isClaudeSessionCommand, type ResumeEntry } from "../resumeRegistry";
import { parseParentPid, pickSessionTerminal, type TerminalCandidate } from "../terminalMatch";

/** Parent chain of `pid` (nearest first; from `known`, every process's parent, when given), at most 8 levels, stopping at launchd. */
async function ancestorPids(pid: number | undefined, known?: ReadonlyMap<number, number>): Promise<number[]> {
  const out: number[] = [];
  let cur = pid;
  for (let depth = 0; cur && cur > 1 && depth < 8; depth++) {
    const stdout = known ? null : await runTool(PS, ["-o", "ppid=", "-p", String(cur)]);
    const parent = known ? known.get(cur) : stdout === null ? null : parseParentPid(stdout);
    if (!parent || parent <= 1) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}

/** What a terminal lookup saw (tabs-debug.json): the window's terminals, the session's pid chain, how it matched. */
export interface TerminalTrace {
  terminals?: TerminalCandidate[];
  pidChain?: number[];
  via?: "match" | "registry" | null;
}

/** The terminals of one activation. */
export class SessionTerminals {
  readonly resumed: ResumeRegistry<vscode.Terminal>; // the ones resumeInTerminal opened, by session id (resumeRegistry.ts)

  constructor(resumed?: Map<string, ResumeEntry<vscode.Terminal>>) {
    this.resumed = new ResumeRegistry(resumed);
  }

  /**
   * The terminal in this window that hosts the session: the one whose shell pid is
   * the session's process or an ancestor of it, else the one terminal named
   * strictly like a `labels` entry (no name match when `labels` is empty), else the
   * live terminal this window started or resumed the session in (its hook record
   * may have no pid yet). Rejects when the terminal lookup itself fails. Fills
   * `trace`, when given, with what the lookup saw.
   */
  async find(
    v: SessionView,
    labels: string[] = [],
    rivals: string[] = [],
    trace?: TerminalTrace,
    parents?: () => Promise<ReadonlyMap<number, number> | undefined>, // asked instead of one `ps` per ancestor
  ): Promise<vscode.Terminal | undefined> {
    const terms = vscode.window.terminals;
    const pids = await Promise.all(terms.map((t) => Promise.resolve(t.processId).catch(() => undefined)));
    const candidates = terms.map((t, i) => ({ name: t.name, pid: pids[i] ?? undefined }));
    const pidChain = v.pid && terms.length ? [v.pid, ...(await ancestorPids(v.pid, parents && ((await parents()) ?? new Map())))] : [];
    const hit = terms[pickSessionTerminal(candidates, labels, pidChain, rivals)];
    const term = hit ?? this.resumed.liveTerminalFor(v.sessionId);
    if (trace) {
      trace.terminals = candidates;
      trace.pidChain = pidChain;
      trace.via = hit ? "match" : term ? "registry" : null;
    }
    return term;
  }

  /**
   * True when `pid` still runs this session's provider: Codex (never a shared
   * app-server), the Claude Code extension's binary or a `claude` CLI. The pid of
   * the session's live resume terminal needs no hook record but must be exactly
   * `claude --resume <session id>`.
   */
  verifyKillTarget(view: SessionView, pid = view.pid): Promise<boolean> {
    const resumed = !!pid && view.provider === "claude" && this.resumed.livePids().get(view.sessionId) === pid;
    if (!pid || (!resumed && !view.capabilities.kill)) return Promise.resolve(false);
    return new Promise((resolve) => {
      execFile(
        PS,
        ["-p", String(pid), "-o", "command="],
        { timeout: 3000 },
        (error, stdout) => {
          if (error || !stdout) {
            resolve(false);
            return;
          }
          const raw = String(stdout).trim();
          const command = raw.toLowerCase();
          if (view.provider === "codex") {
            resolve(
              /(?:^|[/\s])codex(?:\s|$)/.test(command) &&
                !/(?:^|\s)app-server(?:\s|$)/.test(command),
            );
            return;
          }
          if (/(?:^|[/\s])remote-tab front\s/.test(raw)) {
            resolve(false); // the relay of a session on another Mac names the claude binary too
            return;
          }
          if (resumed) {
            resolve(isClaudeSessionCommand(raw, view.sessionId));
            return;
          }
          resolve((command.includes("anthropic.claude-code") && command.includes("resources")) || isClaudeCliCommand(raw));
        },
      );
    });
  }
}
