/**
 * The typing sweep: one text typed into the prompt of every queued Claude session, one after
 * the other. Resume All, auto-resume and the model and effort commands run it.
 */
import { execFile } from "child_process";
import * as vscode from "vscode";
import { stillLimited } from "../autoResume";
import type { Automation, AutomationGate } from "../automationGate";
import { writeGlobalEffort } from "../core";
import { findSessionTab, focusTab, matchCandidates, NO_TAB_MESSAGE } from "../kernel/editorTabs";
import type { Kernel } from "../kernel/features";
import type { promptTyper } from "../kernel/promptTyping";
import type { Commands } from "../kernel/router";
import { focusSkip } from "../keystrokeTyping";
import type { SessionView } from "../providers/types";
import { groupOf, truncate } from "../view";
import { IDLE_MIN_MS } from "../wakeTabs";

export interface TypingSweepDeps {
  rows(): SessionView[]; // this Mac's sessions
  gate(): AutomationGate;
  idleMs(): Promise<number | undefined>; // since the last keyboard or mouse input; undefined: unreadable
  mayWriteSettings(): boolean; // false in observer mode, which tells the user why
  typeIntoFocused: ReturnType<typeof promptTyper>;
}

export interface TypingSweep {
  sweeping(): boolean;
  stop(msg?: string): void;
  rivalLabels(v: SessionView): string[];
  inThisWindow(views: SessionView[]): SessionView[];
  resume(queue: SessionView[], feature?: Automation, cut?: () => void): void; // `cut`: this build ended in the middle of it
  commands: Commands;
}

export function typingSweep(kernel: Kernel, deps: TypingSweepDeps): TypingSweep {
  const { log } = kernel;
  const cfg = kernel.host.configuration;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeActive = false;
  let endSweep: (() => void) | undefined; // detaches the running sweep from its automation gate signal
  let cutShort: (() => void) | undefined; // the running sweep's `cut`

  const stopResume = (msg?: string) => {
    resumeActive = false;
    endSweep?.();
    endSweep = undefined;
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
    if (msg) vscode.window.showInformationMessage(msg);
  };

  /** Title candidates of every other listed session: a tab or terminal name they match too is ambiguous. */
  function rivalLabels(v: SessionView): string[] {
    return deps.rows().filter((o) => o.sessionId !== v.sessionId).flatMap((o) => matchCandidates(o));
  }

  /** The sessions among `views` whose one matching tab (findSessionTab) is in this window: the typing sweep's queue. */
  function inThisWindow(views: SessionView[]): SessionView[] {
    return views.filter((v) => findSessionTab(v, rivalLabels(v)) !== null);
  }

  /** No keyboard or mouse input for IDLE_MIN_MS, the rule wake and continuity use for "nobody is at it"; unreadable counts as someone there. */
  const inputIdle = async (): Promise<boolean> => {
    const ms = await deps.idleMs();
    return ms !== undefined && ms >= IDLE_MIN_MS;
  };

  /** The resume sweep over `queue`: resumePrompt typed into each session, staggered (resumeAll, auto-resume). */
  function startResumeSweep(queue: SessionView[], feature: Automation = "typingSweep", cut?: () => void): void {
    const c = cfg();
    // Collapse newlines so a single resumePrompt value can never encode more
    // than one Return keystroke (osascript `keystroke` submits on each \n).
    const prompt = c.get<string>("resumePrompt", "resume").replace(/[\r\n]+/g, " ").slice(0, 500);
    startTypingSweep(queue, prompt, {
      staggerSec: Math.max(5, c.get<number>("resumeStaggerSeconds", 60)),
      doneLabel: "resume",
      autoType: c.get<boolean>("resumeAutoType", true),
      feature,
      cut,
    });
  }

  /**
   * Generic OS-keystroke sweep: focuses each queued session and types `text`
   * + Enter into it, one every `opts.staggerSec`. Shared by "Resume All" and
   * the "Set Model/Effort for All Sessions" commands so they all get the same
   * safety rails: the resumeActive/stopResume guard (so "Stop Resume Sweep"
   * always works), the modal "about to type..." confirmation before any
   * unattended typing unless nobody is at the keyboard (then every step waits
   * for idle input instead), accessibility-error handling, a frontmost + active-tab
   * re-verification right before each keystroke, and self-chained scheduling
   * (never overlaps, never double-types). A session skipped because the keyboard
   * focus was not where typing needs it (focusSkip) gets one more try after the
   * rest of the queue.
   */
  function startTypingSweep(
    queue: SessionView[],
    text: string,
    opts: { staggerSec: number; doneLabel: string; submitDelayMs?: number; autoType?: boolean; feature?: Automation; cut?: () => void },
  ): void {
    const feature = opts.feature ?? "typingSweep";
    const off = deps.gate().blocker(feature);
    if (off) {
      vscode.window.showInformationMessage(`Claude Sessions: ${opts.doneLabel} is off: ${off}.`);
      return;
    }
    // These commands type Claude slash-commands into the focused Claude input.
    // Keep this guard even when the caller already filtered by capability so a
    // mixed-provider command argument can never receive unattended keystrokes.
    // Only sessions whose one matching tab is in this window are queued.
    queue = inThisWindow(queue.filter((v) => v.provider === "claude" && v.capabilities.bulkInput));
    if (!queue.length) {
      vscode.window.showInformationMessage(`Claude Sessions: no open sessions in this window to ${opts.doneLabel}.`);
      return;
    }
    stopResume();
    const stagger = Math.max(3, opts.staggerSec);
    const auto = opts.autoType ?? true;
    let i = 0;
    let typed = 0;
    let skipped = 0;
    const again: SessionView[] = []; // skipped for the keyboard focus: one more try each after the rest of the queue
    let secondTry = false; // the queue now holds those sessions
    resumeActive = true;
    cutShort = opts.cut;
    // Turning tab automation or the sweep's own setting off stops it at once (automationGate.ts).
    const signal = deps.gate().signal(feature);
    const onAbort = (): void => stopResume(`Claude Sessions: ${opts.doneLabel} stopped: ${String(signal.reason)}.`);
    signal.addEventListener("abort", onAbort, { once: true });
    const detach = (): void => signal.removeEventListener("abort", onAbort);
    endSweep = detach;
    // Still the running sweep: stopResume clears endSweep and a newer sweep replaces it.
    const current = (): boolean => resumeActive && endSweep === detach;
    // Started without the confirmation because nobody was at the keyboard: then each step waits for idle input.
    let unattended = false;
    let waitLogged = false;

    // Self-chaining: each step is fully awaited before the next is scheduled, so
    // a slow step (jump + osascript) can never overlap another and type twice.
    const runOne = async () => {
      if (!resumeActive) return;
      if (i >= queue.length && again.length) {
        queue = again.splice(0);
        i = 0;
        secondTry = true;
      }
      if (i >= queue.length) {
        stopResume(
          auto
            ? `Claude Sessions: ${opts.doneLabel} done · typed ${typed}, skipped ${skipped}.`
            : `Claude Sessions: ${opts.doneLabel} done (${queue.length}).`,
        );
        return;
      }
      if (unattended) {
        const idle = await inputIdle();
        if (!current()) return;
        if (!idle) {
          if (!waitLogged) log(`${opts.doneLabel} waits: keyboard or mouse used in the last ${IDLE_MIN_MS / 1000} s`);
          waitLogged = true;
          resumeTimer = setTimeout(runOne, IDLE_MIN_MS);
          return;
        }
        waitLogged = false;
      }
      const v = queue[i++];
      if (feature === "autoResume" && !stillLimited(deps.rows(), v.sessionId)) {
        skipped++;
        log(`${opts.doneLabel} skip ${v.key}: it continued on its own or hit a longer limit`);
        if (resumeActive) resumeTimer = setTimeout(runOne, 0); // nothing was shown or typed
        return;
      }
      const rivals = rivalLabels(v);
      const tab = findSessionTab(v, rivals);
      if (!tab) {
        // Its tab closed, or no longer is the one match, since the sweep began: skip it, never prompt.
        skipped++;
        log(`${opts.doneLabel} skip ${v.key}: ${NO_TAB_MESSAGE}`);
        if (resumeActive) resumeTimer = setTimeout(runOne, 0); // nothing was shown or typed
        return;
      }
      try {
        const held = deps.gate().blocker(feature); // right before the tab is shown
        if (held) {
          stopResume(`Claude Sessions: ${opts.doneLabel} stopped: ${held}.`);
          return;
        }
        await focusTab(tab.gi, tab.ti); // by its index; also when active, so the keyboard focus moves into the tab
        if (!resumeActive) return;

        if (!auto) {
          vscode.window
            .showInformationMessage(`${opts.doneLabel} ${i}/${queue.length}: "${truncate(v.title, 40)}" · press Enter`, "Stop")
            .then((x) => {
              if (x === "Stop") stopResume("Claude Sessions: resume sweep stopped.");
            });
        } else {
          const t = await deps.typeIntoFocused(text, opts.submitDelayMs, () => resumeActive, {
            activate: true,
            tabActive: () => findSessionTab(v, rivals)?.active === true,
            label: `${opts.doneLabel} ${v.key}${secondTry ? " (second try)" : ""}`,
          });
          if (!t.ok && t.reason === "aborted") return;
          if (!t.ok && !secondTry && focusSkip(t.reason)) {
            again.push(v); // counted after its second try
          } else if (!t.ok && (t.reason === "not-frontmost" || t.reason === "tab-mismatch")) {
            skipped++; // logged by typeIntoFocusedSession
          } else {
            if (!t.ok) {
              if (t.reason === "accessibility") {
                stopResume();
                vscode.window
                  .showErrorMessage(
                    'Auto-resume needs Accessibility permission. Enable "Visual Studio Code" in System Settings > Privacy & Security > Accessibility, then run the sweep again.',
                    "Open Settings",
                  )
                  .then((x) => {
                    if (x === "Open Settings")
                      execFile(
                        "open",
                        ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
                        () => {},
                      );
                  });
                return; // stop the sweep entirely
              }
              skipped++;
            } else {
              typed++;
            }
          }
        }
      } catch (e) {
        log(`${opts.doneLabel} step error: ` + String(e));
      }
      if (resumeActive) resumeTimer = setTimeout(runOne, stagger * 1000);
    };

    if (auto) {
      void (async () => {
        const away = await inputIdle();
        if (!current()) return;
        if (away) {
          // Nobody at the keyboard can answer a confirmation, and nobody types into the
          // prompt the sweep focuses: start now. typeIntoPrompt still
          // checks before every keystroke that the Claude Code prompt input has the focus.
          unattended = true;
          log(`${opts.doneLabel}: no keyboard or mouse input for ${IDLE_MIN_MS / 1000} s, started without the confirmation`);
          vscode.window
            .showInformationMessage(
              `Claude Sessions: you were away, so ${opts.doneLabel} started without asking: typing "${text}" + Enter into ${queue.length} session(s), one every ${stagger}s, only while the keyboard and mouse are idle.`,
              "Stop",
            )
            .then((x) => {
              if (x === "Stop" && current()) stopResume(`Claude Sessions: ${opts.doneLabel} stopped.`);
            });
          void runOne();
          return;
        }
        // Defense in depth: keystrokes land in whatever has OS keyboard focus,
        // and the tab-active check cannot guarantee focus is the Claude input
        // (it may be a terminal, search box, etc.). Someone is at the keyboard:
        // require one explicit confirmation before any unattended typing begins this sweep.
        vscode.window
          .showWarningMessage(
            `Claude Sessions: about to type "${text}" + Enter into the focused editor for ${queue.length} session(s), one every ${stagger}s. Put your cursor in the Claude input and keep VS Code frontmost.`,
            { modal: true },
            "Start typing",
          )
          .then((choice) => {
            if (choice !== "Start typing") {
              stopResume();
              return;
            }
            void runOne();
          });
      })();
    } else {
      vscode.window.showInformationMessage(
        `Claude Sessions: resuming ${queue.length} sessions, one every ${stagger}s. Press Enter in each.`,
      );
      void runOne();
    }
  }

  kernel.ctx.subscriptions.push({
    dispose() {
      if (resumeActive) cutShort?.();
      stopResume();
    },
  });
  return {
    sweeping: () => resumeActive,
    stop: stopResume,
    rivalLabels,
    inThisWindow,
    resume: startResumeSweep,
    commands: {
      "claudeSessionMonitor.stopResumeAll": () =>
        stopResume("Claude Sessions: resume sweep stopped."),
      "claudeSessionMonitor.resumeAll": () => {
        startResumeSweep(
          deps.rows().filter((v) => v.provider === "claude" && v.capabilities.bulkInput && groupOf(v) !== "ended"),
        );
      },
      "claudeSessionMonitor.setModelAll": async () => {
        const queue = deps.rows().filter(
          (v) => v.provider === "claude" && v.capabilities.bulkInput && groupOf(v) !== "ended",
        );
        const items: { label: string; value: string }[] = [
          { label: "Opus 4.8", value: "opus" },
          { label: "Sonnet 5", value: "sonnet" },
          { label: "Haiku 4.5", value: "haiku" },
          { label: "Fable 5", value: "claude-fable-5" },
          { label: "Default (recommended)", value: "default" },
          { label: "Custom…", value: "" },
        ];
        const pick = await vscode.window.showQuickPick(
          items.map((it) => it.label),
          { placeHolder: "Model to set for every open session" },
        );
        if (!pick) return;
        let value = items.find((it) => it.label === pick)?.value;
        if (pick === "Custom…") {
          const custom = await vscode.window.showInputBox({
            prompt: "Model id or alias (e.g. claude-opus-4-8)",
            placeHolder: "claude-opus-4-8",
          });
          if (!custom?.trim()) return;
          value = custom.trim();
        }
        if (!value) return;
        startTypingSweep(queue, `/model ${value}`, {
          feature: "typingSweep",
          staggerSec: Math.max(3, cfg().get<number>("commandStaggerSeconds", 8)),
          doneLabel: "set model",
          submitDelayMs: 500,
        });
      },
      "claudeSessionMonitor.setEffortAll": async () => {
        if (!deps.mayWriteSettings()) return; // it writes ~/.claude/settings.json
        const queue = inThisWindow(
          deps.rows().filter((v) => v.provider === "claude" && v.capabilities.bulkInput && groupOf(v) !== "ended"),
        );
        const level = await vscode.window.showQuickPick(["low", "medium", "high", "xhigh", "max"], {
          placeHolder: "Reasoning effort to set for every open session",
        });
        if (!level) return;
        if (!writeGlobalEffort(level)) {
          vscode.window.showErrorMessage(
            "Claude Sessions: could not update effortLevel in ~/.claude/settings.json — sweep aborted.",
          );
          return;
        }
        vscode.window.showInformationMessage(
          `Claude Sessions: effortLevel set to "${level}"; sweeping /effort into ${queue.length} open session(s).`,
        );
        startTypingSweep(queue, `/effort ${level}`, {
          feature: "typingSweep",
          staggerSec: Math.max(3, cfg().get<number>("commandStaggerSeconds", 8)),
          doneLabel: "set effort",
          submitDelayMs: 500,
        });
      },
    },
  };
}
