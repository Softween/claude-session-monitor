/**
 * Account switches this window makes itself (pure logic in ../rotation.ts and ../accountSwitch.ts) as a feature
 * module: a card's Switch button, the picker, Rotate, the automatic rotation and a remote switch. The one place
 * that writes Claude Code's login (keychain and ~/.claude.json).
 */
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { acquireSwitchLock, autoRotateOn, remoteSwitch as routeRemoteSwitch, waitForSwitchLock } from "../accountSwitch";
import { readCliVault } from "../cliVault";
import { officialUsageFileFor, readAccountsFile } from "../core";
import type { Kernel } from "../kernel/features";
import { SECURITY } from "../remote";
import type { CommandOutcome } from "../remoteBridge";
import { KEYCHAIN_SERVICE, performSwitch, pickBestAccount, remainingSummary, shouldAutoRotate, vaultIdentKey, vaultOauthKey, type SwitchDeps } from "../rotation";
import { readPanel, switchInstalled } from "../switchPanel";
import { claudePlanLabel } from "../view";
import { SWITCH_LOCK_FILE, type LoginVault, type SharedAccounts } from "./loginVault";
import type { RemoteFeatureDeps } from "./remote";

type RemoteAccounts = ReturnType<RemoteFeatureDeps["accounts"]>;

export interface AccountSwitcherDeps extends SharedAccounts {
  vault: Pick<LoginVault, "readVaultOauth" | "readOwnLogin" | "askProfile">;
  syncActive(): Promise<unknown>; // reads again which login is active
  pollUsage(): Promise<void>; // the new login's usage, now
  use(email: string): string | null; // switch through claude-switch; why not when it did not start
  mayWrite(): boolean; // false in observer mode, which tells the user why
  changed(): void; // redraw the Usage limits view
}

export interface AccountSwitcher {
  switching(): boolean;
  switchToAccount(targetId: string): Promise<void>;
  /** After a good usage poll: move to the account with the most room when the active one is nearly used up (setting autoRotate). */
  maybeAutoRotate(): void;
  pickAndSwitchAccount(): Promise<void>;
  rotateToBest(): Promise<void>;
  forgetOtherAccounts(): Promise<void>;
  remoteAccounts(): RemoteAccounts;
  remoteSwitch(account: string): Promise<CommandOutcome>;
}

export function accountSwitcher(kernel: Kernel, deps: AccountSwitcherDeps): AccountSwitcher {
  const { allowed, log } = kernel;
  const cfg = kernel.host.configuration;
  const { accounts, login, logins, vault } = deps;
  let lastSwitchTs = 0;
  let switching = false;

  function securityExec(args: string[]): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      // Never propagate `err` itself: execFile errors embed the full argv (which
      // may carry credentials) in err.message/err.cmd. Report code + stderr only.
      execFile(SECURITY, args, { encoding: "utf8", timeout: 8000 }, (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code ?? "error";
          reject(new Error(`security ${args[0]} failed (${String(code)}): ${String(stderr || "").trim().slice(0, 200)}`));
        } else resolve(String(stdout).trim());
      });
    });
  }

  const switchDeps: SwitchDeps = {
    lock: () => waitForSwitchLock(SWITCH_LOCK_FILE),
    readKeychain: async () => {
      const user = process.env.USER || os.userInfo().username || "";
      try {
        return await securityExec(["find-generic-password", "-a", user, "-w", "-s", KEYCHAIN_SERVICE]);
      } catch {
        return undefined;
      }
    },
    writeKeychain: async (json) => {
      const user = process.env.USER || os.userInfo().username || "";
      // Hex-encoded (-X) exactly like the Claude CLI writes it; argv exposure is identical to the CLI's own login.
      await securityExec(["add-generic-password", "-U", "-a", user, "-s", KEYCHAIN_SERVICE, "-X", Buffer.from(json, "utf8").toString("hex")]);
    },
    getSecret: async (k) => logins.get(k),
    setSecret: async (k, v) => logins.store(k, v),
    readClaudeJson: async () => {
      try {
        return await fs.promises.readFile(`${os.homedir()}/.claude.json`, "utf8");
      } catch {
        return undefined;
      }
    },
    writeClaudeJson: async (text) => {
      const file = `${os.homedir()}/.claude.json`;
      const tmp = `${file}.csm-${process.pid}.tmp`;
      let mode = 0o600;
      try {
        mode = (await fs.promises.stat(file)).mode & 0o777;
      } catch {
        /* keep default */
      }
      await fs.promises.writeFile(tmp, text, { mode });
      await fs.promises.rename(tmp, file);
    },
    ownerOf: async (blob) => (await vault.askProfile(blob)).uuid,
    fetchFn: (url, init) => fetch(url, init),
    now: () => Date.now(),
  };

  async function switchToAccount(targetId: string, auto = false): Promise<void> {
    if (!(auto ? allowed("rotation") : deps.mayWrite())) return; // observer mode: no keychain or ~/.claude.json write
    if (process.platform !== "darwin") {
      vscode.window.showErrorMessage("Agent Sessions: switching Claude accounts is only supported on macOS.");
      return;
    }
    if (switching) return;
    accounts.adopt(readAccountsFile());
    const target = accounts.file.accounts.find((a) => a.id === targetId);
    if (!target) {
      vscode.window.showErrorMessage("Agent Sessions: unknown Claude account.");
      return;
    }
    if (target.id === accounts.file.activeId) {
      vscode.window.showInformationMessage(`Agent Sessions: already on ${target.email}.`);
      return;
    }
    switching = true;
    const before = lastSwitchTs;
    if (auto) lastSwitchTs = Date.now(); // a refused automatic switch waits its 10 minutes too
    try {
      if (switchInstalled() && (await vault.readVaultOauth(targetId)) && !(await vault.readOwnLogin(targetId, (await readCliVault(targetId, log))?.claudeAiOauth))) {
        vscode.window.showErrorMessage(`Agent Sessions: the stored login of ${target.email} may belong to another computer. Log in with it once here (claude /login).`);
        return;
      }
      const r = await performSwitch(auto ? { ...switchDeps, lock: () => acquireSwitchLock(SWITCH_LOCK_FILE) } : switchDeps, targetId, target.email);
      if (!r.ok && r.busy && auto) {
        lastSwitchTs = before; // another window switches or renews: the next poll decides again
        return;
      }
      if (!r.ok) {
        vscode.window.showErrorMessage(`Agent Sessions: ${r.error}`);
        return;
      }
      if (r.refreshed?.accessToken) {
        await logins.store(`csm.token.${targetId}`, r.refreshed.accessToken);
      }
      lastSwitchTs = Date.now();
      accounts.save({ ...readAccountsFile(), activeId: targetId });
      login.forgetCredentials();
      login.forgetIdentity();
      vscode.window.showInformationMessage(
        `${auto ? "Auto-rotate: s" : "S"}witched Claude Code to ${r.email}. New sessions use it; running sessions switch at their next token refresh.`,
      );
      await deps.syncActive(); // the poll puts back the login this window follows: first it has to follow the new one
      await deps.pollUsage();
    } catch (e) {
      log("switch failed: " + String(e));
      vscode.window.showErrorMessage(`Agent Sessions: could not switch accounts (${String(e)})`);
    } finally {
      switching = false;
    }
  }

  function maybeAutoRotate(): void {
    if (!allowed("rotation")) return;
    const c = cfg();
    const rc = {
      autoRotate: autoRotateOn(c.get<boolean>("autoRotate", false), switchInstalled()), // claude-switch rotates by itself
      rotateAtPercent: c.get<number>("rotateAtPercent", 90),
    };
    if (!rc.autoRotate || switching) return;
    const views = accounts.current().accounts;
    const active = views.find((a) => a.active);
    const best = pickBestAccount(views);
    if (!active || !best || !shouldAutoRotate(active, best, rc, lastSwitchTs, Date.now())) return;
    if (readAccountsFile().activeId !== active.id) return; // another window already switched
    void switchToAccount(best.id, true);
  }

  async function pickAndSwitchAccount(): Promise<void> {
    const views = accounts.current().accounts;
    if (!views.length) {
      vscode.window.showInformationMessage("Agent Sessions: only one Claude account is known. Log in with another one (claude /login) first.");
      return;
    }
    const bestId = pickBestAccount(views)?.id;
    const picked = await vscode.window.showQuickPick(
      views.map((v) => ({
        label: `${v.stale ? "$(circle-slash) " : ""}${v.email}${v.active ? " (active)" : ""}${v.id === bestId ? " ★" : ""}`,
        description: v.stale ? "(needs /login)" : remainingSummary(v.gauges),
        id: v.id,
      })),
      { placeHolder: "Switch Claude Code to which account?" },
    );
    if (picked) await switchToAccount(picked.id);
  }

  async function rotateToBest(): Promise<void> {
    const views = accounts.current().accounts;
    const best = pickBestAccount(views);
    if (!best) {
      vscode.window.showInformationMessage("Agent Sessions: no other Claude account with usage data to rotate to.");
      return;
    }
    if (best.active) {
      vscode.window.showInformationMessage("Already on the account with the most headroom");
      return;
    }
    await switchToAccount(best.id);
  }

  /** Command: drop every account but the active one, with its stored tokens and usage. */
  async function forgetOtherAccounts(): Promise<void> {
    if (!deps.mayWrite()) return;
    const release = await waitForSwitchLock(SWITCH_LOCK_FILE); // a renewal under way would store the account's new tokens again
    if (!release) {
      vscode.window.showWarningMessage("Agent Sessions: an account switch or a token renewal is running. Try again in a moment.");
      return;
    }
    try {
      await forgetUnderLock();
    } finally {
      release();
    }
  }

  async function forgetUnderLock(): Promise<void> {
    accounts.adopt(readAccountsFile()); // another window may have a fresher registry
    const keepId = accounts.file.activeId;
    if (!keepId) {
      vscode.window.showWarningMessage(
        "Claude Sessions: the active account is not known yet — try again after the next usage refresh.",
      );
      return;
    }
    const drop = accounts.file.accounts.filter((a) => a.id !== keepId);
    for (const a of drop) {
      try {
        await logins.delete(`csm.token.${a.id}`);
        await logins.delete(vaultOauthKey(a.id));
        await logins.delete(vaultIdentKey(a.id));
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(officialUsageFileFor(a.id));
      } catch {
        /* may not exist */
      }
      accounts.usage.delete(a.id);
    }
    const active = accounts.file.accounts.find((a) => a.id === keepId);
    accounts.save({ v: 1, accounts: active ? [active] : [], activeId: keepId });
    vscode.window.showInformationMessage(
      drop.length
        ? `Claude Sessions: forgot ${drop.length} other account(s) and deleted their stored tokens.`
        : "Claude Sessions: no other accounts stored.",
    );
    deps.changed();
  }

  function remoteAccounts(): RemoteAccounts {
    const known = accounts.current().accounts;
    if (known.length) return { accounts: known, bestId: pickBestAccount(known)?.id ?? null };
    const active = accounts.file.accounts.find((a) => a.id === accounts.file.activeId);
    if (!active) return { accounts: [], bestId: null };
    const u = accounts.activeUsage();
    const one = {
      id: active.id,
      email: active.email,
      plan: kernel.config.planLabelFor(active.email) ?? claudePlanLabel(active.tier),
      active: true,
      gauges: (u?.gauges ?? []).map((g) => ({ key: g.key, label: g.label, pct: g.pct, resetMs: g.resetMs })),
    };
    return { accounts: [one], bestId: null };
  }

  /** Remote switchAccount: through claude-switch when it is installed, else the extension's own switch (accountSwitch.ts). */
  function remoteSwitch(account: string): Promise<CommandOutcome> {
    return routeRemoteSwitch(account, {
      accounts: () => accounts.current().accounts,
      switchInstalled: () => switchInstalled(),
      readPanel: () => readPanel(),
      nowMs: () => Date.now(),
      busy: () => switching,
      startUse: (email) => deps.use(email),
      switchDirect: async (id) => {
        await switchToAccount(id);
        return accounts.file.activeId === id;
      },
    });
  }

  return {
    switching: () => switching,
    switchToAccount,
    maybeAutoRotate,
    pickAndSwitchAccount,
    rotateToBest,
    forgetOtherAccounts,
    remoteAccounts,
    remoteSwitch,
  };
}
