/**
 * The claude-switch CLI behind the Usage limits view (Use buttons, skip boxes, manual refresh) as a feature module.
 * claude-switch owns switching where it is installed; this only shells out to it (../switchRunner.ts) and tells the
 * panel how that went. No shell, no token in args or logs.
 */
import * as vscode from "vscode";
import { USE_STUCK_MS, useOutcome, useStartMs } from "../activeAccount";
import type { AccountState } from "../kernel/accountState";
import type { Kernel } from "../kernel/features";
import { SWITCH_CLI, installedPanel, panelFresh, switchInstalled } from "../switchPanel";
import { SwitchRunner, busyText, exitText, lastLine, spawnFailureText } from "../switchRunner";

/** The part of the limits payload that shows a running or finished `use` and a refused skip box change. */
interface ClaudeSwitchPayload {
  usePending?: string;
  useResult?: { email: string; at: number; ok: boolean; text: string; running?: boolean };
  skipFailed?: { email: string; at: number };
}

export interface ClaudeSwitchCliDeps {
  accounts: AccountState;
  syncActive(): Promise<boolean>; // re-resolve the active login now
  refusal(): string; // why observer mode refuses
  changed(): void; // redraw the Usage limits view, which re-reads panel.json
}

export interface ClaudeSwitchCli {
  useAccountViaCli(email: string, clickedAt?: number): string | null;
  setExcludedViaCli(email: string, excluded: boolean, clickedAt?: number): void;
  /** Have claude-switch poll its accounts now (`tick --fresh`), after a manual refresh. Never throws. */
  refreshPanel(): void;
  payload(): ClaudeSwitchPayload;
  busy(): boolean; // a claude-switch run is under way
}

export function claudeSwitchCli(kernel: Kernel, deps: ClaudeSwitchCliDeps): ClaudeSwitchCli {
  const { allowed, log } = kernel;
  const { accounts } = deps;
  type UseFinish = (ok: boolean, text: string, cliMs: number | null, running?: boolean) => void;
  type UseRun = { email: string; started: number; finish: UseFinish };
  let usePending: UseRun | null = null; // the `claude-switch use` the panel shows as "Switching…"
  let useDone: { email: string; at: number; ok: boolean; text: string; until: number; running?: boolean } | null = null;
  let skipFailed: { email: string; at: number; until: number } | null = null; // last skip box change claude-switch did not apply
  const switchRunner = new SwitchRunner(SWITCH_CLI); // one `use`, `tick --fresh` or `exclude`/`include` at a time, never signaled

  /**
   * claude-switch owns switching; this only shells out to its `use` command (no
   * shell, no token in args or logs). The panel shows "Switching…" while it runs;
   * on exit the active login is re-resolved and the panel re-rendered at once,
   * with the outcome in the panel, and the click-to-render time is logged.
   * Returns null once `use` started, else why it did not (shown in the panel too).
   */
  function useAccountViaCli(email: string, clickedAt?: number): string | null {
    const received = Date.now();
    const t0 = useStartMs(clickedAt, received);
    const at = typeof clickedAt === "number" ? clickedAt : received;
    const finish: UseFinish = (ok, text, cliMs, running = false) => {
      useDone = { email, at, ok, text, until: running ? Infinity : Date.now() + (ok ? 10_000 : 30_000), ...(running ? { running } : {}) };
      deps.changed();
      log(`use: ${email} ${Date.now() - t0}ms (${cliMs === null ? "cli not run" : `cli ${cliMs}ms`}, ${ok ? "ok" : running ? "still running" : "failed"}: ${text})`);
      vscode.window.setStatusBarMessage(`claude-switch use ${email}: ${text.slice(0, 160)}`, 8000);
    };
    const refuse = (text: string): string => {
      finish(false, text, null);
      return text;
    };
    if (!allowed("accountWrites")) return refuse(deps.refusal());
    if (usePending) return refuse(`already switching to ${usePending.email}`);
    const panel = installedPanel();
    if (!panelFresh(panel, Date.now()) || !(panel.accounts ?? []).some((a) => a.email === email)) {
      return refuse("claude-switch does not list this account right now (panel.json missing, stale or without it)");
    }
    const run: UseRun = { email, started: Date.now(), finish };
    const launch = switchRunner.start(["use", email], { timeoutMs: USE_STUCK_MS, onTimeout: () => stopWaitingForUse(run) });
    if (!launch.started) return refuse(busyText(launch.running, Date.now()));
    usePending = run;
    deps.changed();
    void launch.done.then(
      (res) => {
        const cliMs = Date.now() - run.started;
        const out = useOutcome(res);
        void deps.syncActive()
          .catch((e: unknown) => {
            log("use: re-resolve failed " + String(e));
            return false;
          })
          .then(() => {
            if (usePending === run) usePending = null; // after the UI timeout the panel already stopped showing "Switching…"
            const now = accounts.file.accounts.find((a) => a.id === accounts.file.activeId)?.email;
            if (out.ok && now?.toLowerCase() !== email.toLowerCase()) finish(false, `claude-switch exited without error but the active login is ${now ?? "unknown"}`, cliMs);
            else finish(out.ok, out.text, cliMs);
          });
      },
      (e: unknown) => {
        // Not started (ENOENT, EACCES, E2BIG): without this the button stays "Switching…" until the UI timeout.
        if (usePending === run) usePending = null;
        finish(false, spawnFailureText(e, SWITCH_CLI), null);
      },
    );
    return null;
  }

  /** The UI timeout of a `use`: the panel stops showing "Switching…" and says the run goes on; the process is never signaled and its exit is still handled. */
  function stopWaitingForUse(run: UseRun): void {
    if (usePending !== run) return;
    usePending = null;
    run.finish(false, `claude-switch use has been running for ${USE_STUCK_MS / 1000} s; the panel will update from panel.json when it finishes`, Date.now() - run.started, true);
  }

  /**
   * The skip box: `claude-switch exclude|include <email>` through the same runner as
   * `use` (one claude-switch run at a time, never signaled). While another run is in
   * flight the change is refused with a warning, not queued. On success panel.json is
   * re-read at once; on failure the CLI's message is shown and the webview drops its
   * optimistic box state.
   */
  function setExcludedViaCli(email: string, excluded: boolean, clickedAt?: number): void {
    const at = typeof clickedAt === "number" ? clickedAt : Date.now();
    const cmd = excluded ? "exclude" : "include";
    const fail = (text: string): void => {
      skipFailed = { email, at, until: Date.now() + 30_000 };
      deps.changed();
      log(`${cmd}: ${email} failed: ${text}`);
      void vscode.window.showWarningMessage(`claude-switch ${cmd} ${email}: ${text}`);
    };
    if (!allowed("accountWrites")) {
      fail(deps.refusal());
      return;
    }
    if (!(installedPanel()?.accounts ?? []).some((a) => a.email === email)) {
      fail("claude-switch does not list this account (panel.json missing or without it)");
      return;
    }
    const launch = switchRunner.start([cmd, email]);
    if (!launch.started) {
      fail(`${busyText(launch.running, Date.now())}; try again when it ends`);
      return;
    }
    void launch.done.then(
      (res) => {
        if (res.code !== 0) {
          fail(lastLine(res.stderr) || lastLine(res.stdout) || exitText(res, cmd));
          return;
        }
        const out = lastLine(res.stdout) || `${cmd} ${email}: done`;
        log(`${cmd}: ${email} ok: ${out}`);
        vscode.window.setStatusBarMessage(`claude-switch: ${out.slice(0, 160)}`, 8000);
        deps.changed(); // re-reads panel.json now, not after the watch debounce
      },
      (e: unknown) => fail(spawnFailureText(e, SWITCH_CLI)),
    );
  }

  function refreshPanel(): void {
    try {
      if (switchInstalled() && allowed("accountWrites")) {
        const launch = switchRunner.start(["tick", "--fresh"]);
        if (!launch.started) {
          vscode.window.setStatusBarMessage(busyText(launch.running, Date.now()), 8000);
        } else {
          launch.done
            .then(
              (res) => {
                const ok = res.code === 0;
                const out = ok ? lastLine(res.stdout) || lastLine(res.stderr) || "done" : lastLine(res.stderr) || lastLine(res.stdout) || exitText(res, "tick --fresh");
                vscode.window.setStatusBarMessage(`claude-switch: ${out.slice(0, 160)}`, 8000);
                deps.changed();
              },
              (e: unknown) => vscode.window.setStatusBarMessage(spawnFailureText(e, SWITCH_CLI), 8000),
            )
            .catch(() => {
              /* never fail the refresh */
            });
        }
      }
    } catch {
      /* never fail the refresh */
    }
  }

  function payload(): ClaudeSwitchPayload {
    return {
      usePending: usePending?.email,
      useResult: useDone && Date.now() < useDone.until ? { email: useDone.email, at: useDone.at, ok: useDone.ok, text: useDone.text, ...(useDone.running ? { running: true } : {}) } : undefined,
      skipFailed: skipFailed && Date.now() < skipFailed.until ? { email: skipFailed.email, at: skipFailed.at } : undefined,
    };
  }

  return { useAccountViaCli, setExcludedViaCli, refreshPanel, payload, busy: () => switchRunner.running() !== null };
}
