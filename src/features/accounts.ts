/**
 * The Claude logins: which one is active, their usage and limit resets, storing them and
 * switching between them. The modules share one account state and call each other only
 * through the functions they are handed here.
 */
import * as os from "os";
import * as vscode from "vscode";
import type { AccountState } from "../kernel/accountState";
import { claudeLogin } from "../kernel/claudeLogin";
import type { Kernel } from "../kernel/features";
import { writePrivateTextAtomic } from "../kernel/privateFiles";
import type { Commands } from "../kernel/router";
import type { Kept } from "../loadRuntime";
import { loginKeySuffix, loginStore } from "../loginScope";
import { readPinnedHost } from "../machineHost";
import type { ObserverMode } from "../observerMode";
import type { OfficialGauge } from "../view";
import { accountSwitcher } from "./accountSwitch";
import { activeAccountFeature } from "./activeAccount";
import { captureFeature } from "./capture";
import { claudeSwitchCli } from "./claudeSwitch";
import { loginVault } from "./loginVault";
import { resetsFeature } from "./resets";
import { usageFeature } from "./usage";

export interface ClaudeAccountsDeps {
  accounts: AccountState;
  kept: Pick<Kept, "seedHolds" | "unansweredClaims">;
  observer: Pick<ObserverMode, "actionAllowed" | "notice">;
  usageAlerts(gauges: readonly OfficialGauge[]): void; // the active login's fresh usage
  pollCodex(): Promise<void>; // now, with a manual refresh of the usage
  changed(): void; // redraw the Usage limits view
}

export function claudeAccounts(kernel: Kernel, { accounts, kept, observer, usageAlerts, pollCodex, changed }: ClaudeAccountsDeps) {
  const logins = loginStore(kernel.ctx.secrets, loginKeySuffix(vscode.env.remoteName, readPinnedHost() ?? os.hostname())); // every stored Claude login (loginScope.ts)
  const shared = { accounts, login: claudeLogin(), logins };
  const mayWrite = (): boolean => observer.actionAllowed("accountWrites");
  const vault = loginVault(kernel, { ...shared, seedHolds: kept.seedHolds, usageHeaders: (token) => resets.usageRequest(token).headers });
  const claudeSwitch = claudeSwitchCli(kernel, { accounts, syncActive: () => activeAccount.syncActive(true), refusal: () => observer.notice("accountWrites"), changed });
  const accountSwitch = accountSwitcher(kernel, {
    ...shared,
    vault,
    syncActive: () => activeAccount.syncActive(true),
    pollUsage: () => usage.pollUsage(true),
    use: (email) => claudeSwitch.useAccountViaCli(email),
    mayWrite,
    changed,
  });
  const activeAccount = activeAccountFeature(kernel, { ...shared, changed });
  const capture = captureFeature(kernel, { ...shared, vault, switching: accountSwitch.switching });
  const usage = usageFeature(kernel, {
    ...shared,
    vault,
    usageRequest: (token) => resets.usageRequest(token),
    storeResets: (id, ts, status) => resets.store(id, ts, status),
    loginSeen: capture.seen,
    polled: (gauges) => {
      usageAlerts(gauges);
      accountSwitch.maybeAutoRotate();
    },
    changed,
  });
  const resets = resetsFeature(kernel, {
    accounts: () => accounts.file,
    usageFail: (id) => accounts.fails.get(id),
    credentials: vault.claimCredentials,
    mayClaim: mayWrite,
    save: writePrivateTextAtomic,
    unanswered: kept.unansweredClaims,
    changed,
  });
  const commands: Commands = {
    "claudeSessionMonitor.refreshUsage": async () => {
      vscode.window.setStatusBarMessage("Agent Sessions: refreshing usage…", 2500);
      await Promise.all([
        kernel.config.claudeEnabled()
          ? capture.capture(true).then(() => usage.pollUsage(true)).then(() => usage.pollOtherAccounts(true))
          : Promise.resolve(),
        pollCodex(),
      ]);
      claudeSwitch.refreshPanel();
    },
    "claudeSessionMonitor.switchAccount": () => accountSwitch.pickAndSwitchAccount(),
    "claudeSessionMonitor.switchToBestAccount": () => accountSwitch.rotateToBest(),
    "claudeSessionMonitor.forgetOtherAccounts": () => accountSwitch.forgetOtherAccounts(),
  };
  return { claudeSwitch, accountSwitch, activeAccount, capture, usage, resets, commands };
}
