/**
 * The active login (pure resolution in ../activeAccount.ts) as a kernel feature.
 * ~/.claude.json oauthAccount (a stat per tick, parsed on change) and a fresh
 * claude-switch panel.json (only with its CLI installed) both name it; the fresher one becomes
 * the registry's activeId right away. A usage fetch or a vault write used to be
 * the only way to move it, and after a claude-switch switch neither happens:
 * the usage API 429s the newly active token and the token is already vaulted.
 */
import { alreadyActive, markActive, panelActive, pickActive, type ActiveCandidate } from "../activeAccount";
import { officialUsageFileFor, readAccountsFile, readOfficialSnapshot, writeAccountsFile } from "../core";
import type { Feature, Kernel } from "../kernel/features";
import { installedPanel } from "../switchPanel";
import type { SharedAccounts } from "./loginVault";

export interface ActiveAccountFeatureDeps extends SharedAccounts {
  changed(): void; // redraw the Usage limits view
}

export interface ActiveAccountFeature extends Feature<{ now: number }> {
  syncActive(force?: boolean): Promise<boolean>;
  followActive(always?: boolean): void;
}

export function activeAccountFeature(kernel: Kernel, deps: ActiveAccountFeatureDeps): ActiveAccountFeature {
  const { allowed, log } = kernel;
  const { accounts, login } = deps;
  let ownActive: ActiveCandidate | undefined; // last ~/.claude.json read that had an identity
  let activeRuns = 0; // syncActive calls started
  let activeApplied = 0; // newest call that resolved: an older one finishing later is dropped
  let activeInflight = 0;

  /** Re-resolve the active login (a tick skips while another call runs; `force` never does); true when activeId moved. */
  async function syncActive(force = false): Promise<boolean> {
    if (!force && activeInflight) return false;
    const run = ++activeRuns;
    activeInflight++;
    try {
      const mtimeMs = await login.identityMtimeMs();
      const ident = mtimeMs === undefined ? undefined : await login.identityAt(mtimeMs);
      if (run < activeApplied) return false;
      activeApplied = run;
      if (ident && mtimeMs !== undefined) ownActive = { id: ident.id, email: ident.email, atMs: mtimeMs, source: "claude.json" };
      const before = accounts.activeNow?.id;
      accounts.activeNow = pickActive(ownActive, panelActive(installedPanel(), Date.now()));
      if (accounts.activeNow?.id !== before) login.forgetIdentity(); // a poll between the two writes of a switch read the new token under the old account
      return accounts.activeNow ? applyActive(accounts.activeNow) : false;
    } finally {
      activeInflight--;
    }
  }

  /** Make `next` the registry's active login when it is not already; the next usage poll re-reads the keychain. */
  function applyActive(next: ActiveCandidate): boolean {
    if (next.id === accounts.file.activeId) return false;
    const disk = readAccountsFile();
    accounts.adopt(markActive(disk, next, Date.now() / 1000));
    if (!alreadyActive(disk, next.id) && allowed("accountWrites")) writeAccountsFile(accounts.file); // every window follows the switch within a tick: only the first one writes
    login.forgetCredentials(); // the keychain holds the new login's token now
    const snap = readOfficialSnapshot(officialUsageFileFor(next.id)); // another window may have polled it more recently
    const known = accounts.usage.get(next.id);
    if (snap?.gauges.length && snap.ts && (!known?.usage || snap.ts > known.usage.ts)) {
      accounts.usage.set(next.id, { usage: { gauges: snap.gauges, ts: snap.ts }, stale: !!snap.tokenStale });
    }
    log(`active: ${next.email} (acct ${next.id.slice(0, 8)}, from ${next.source})`);
    return true;
  }

  /** syncActive for ticks and watchers: re-render when the active login moved, or always when asked. */
  function followActive(always = false): void {
    void syncActive().then(
      (moved) => {
        if (moved || always) deps.changed();
      },
      (e: unknown) => log("active sync error: " + String(e)),
    );
  }

  return {
    name: "limits active login",
    refresh: () => {
      if (kernel.config.claudeEnabled()) followActive();
    },
    syncActive,
    followActive,
  };
}
