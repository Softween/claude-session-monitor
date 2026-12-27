/**
 * The Codex provider as a kernel feature: one app-server client for the main login, whose
 * sessions, usage and health the panels show, and one per extra login (setting
 * codexExtraHomes), usage only. A refresh starts a poll and does not wait for it.
 */
import * as path from "path";
import { CodexAccounts } from "../codexAccounts";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { CodexAppServerClient, codexAccountEmail, expandHomePath, type CodexProviderSnapshot } from "../providers/codex";
import type { ProviderHealth, ProviderUsageSnapshot, SessionView } from "../providers/types";
import { codexSignature } from "../refreshGate";

/** A Codex login besides ~/.codex (setting codexExtraHomes): usage only, its sessions are not listed. */
export interface CodexExtraAccount {
  home: string;
  email: string | null;
  usage: ProviderUsageSnapshot | null;
  health: ProviderHealth;
}

export interface CodexAccountsCtx {
  mainEmail: string | null; // login of ~/.codex, shown on its card once there is a second Codex card
  extras: CodexExtraAccount[];
}

export interface CodexFeatureDeps {
  workspaceOnly(): boolean;
  changed(): void; // a poll brought other data: refresh the panels
}

export interface CodexFeature extends SwitchableFeature<{ now: number }> {
  snapshot(): CodexProviderSnapshot; // the last poll's; also while Codex is switched off
  accounts(): CodexAccountsCtx;
  /** The account email of each of these Codex sessions that has a known one. */
  sessionAccounts(views: readonly SessionView[], nowMs: number): Promise<ReadonlyMap<string, string>>;
  poll(force: boolean): Promise<void>;
  /** One of its settings may have changed: poll at once, over a new connection when the switch or the executable changed. */
  configChanged(changed: (setting: string) => boolean): void;
}

const connecting = (): ProviderHealth => ({ provider: "codex", state: "loading", message: "Connecting to Codex app-server…" });

export function codexFeature(kernel: Kernel, deps: CodexFeatureDeps): CodexFeature {
  const { config, host } = kernel;
  const cfg = host.configuration;
  const enabled = config.codexEnabled;
  const logins = new CodexAccounts();
  let client: CodexAppServerClient | undefined;
  let executable = "";
  let inflight = false;
  let lastPoll = 0;
  let failures = 0;
  let retryAfter = 0;
  let disposed = false;
  let snapshot: CodexProviderSnapshot = { sessions: [], usage: null, health: connecting() };
  // Extra logins: one app-server per CODEX_HOME, polled at most once a minute.
  const extras = new Map<string, { client: CodexAppServerClient; account: CodexExtraAccount }>();
  let extrasInflight = false;
  let lastExtrasPoll = 0;

  function currentClient(): CodexAppServerClient {
    const wanted = cfg().get<string>("codexExecutable", "codex").trim() || "codex";
    if (!client || executable !== wanted) {
      client?.dispose();
      executable = wanted;
      client = new CodexAppServerClient(wanted);
    }
    return client;
  }

  function disconnect(): void {
    client?.dispose();
    client = undefined;
    executable = "";
    failures = 0;
    retryAfter = 0;
    for (const x of extras.values()) x.client.dispose();
    extras.clear();
    lastExtrasPoll = 0;
  }

  /** Usage of the logins in codexExtraHomes; returns true when a card changed. */
  async function pollExtras(now: number, command: string): Promise<boolean> {
    if (extrasInflight || now - lastExtrasPoll < 60) return false;
    const mainHome = expandHomePath(process.env.CODEX_HOME || "~/.codex");
    // User value only: a workspace must not point the app-server at a CODEX_HOME (and its config.toml) of its choosing.
    const userHomes = config.codexExtraHomes();
    const homes = [...new Set((Array.isArray(userHomes) ? userHomes : [])
      .filter((h): h is string => typeof h === "string" && (h.trim().startsWith("~/") || path.isAbsolute(h.trim())))
      .map(expandHomePath))]
      .filter((h) => h !== mainHome);
    for (const [home, x] of extras) {
      if (!homes.includes(home)) {
        x.client.dispose();
        extras.delete(home);
      }
    }
    if (!homes.length) return false;
    extrasInflight = true;
    lastExtrasPoll = now;
    let changed = false;
    try {
      await Promise.all(
        homes.map(async (home) => {
          let entry = extras.get(home);
          if (!entry) {
            entry = { client: new CodexAppServerClient(command, 10_000, home), account: { home, email: null, usage: null, health: connecting() } };
            extras.set(home, entry);
          }
          const r = await entry.client.refreshUsage(now);
          if (extras.get(home) !== entry) return; // removed or replaced while in flight
          const account: CodexExtraAccount = { home, email: codexAccountEmail(home), usage: r.usage, health: r.health };
          const before = JSON.stringify({ ...entry.account, usage: entry.account.usage?.gauges, health: entry.account.health.state });
          const after = JSON.stringify({ ...account, usage: account.usage?.gauges, health: account.health.state });
          entry.account = account;
          if (before !== after) changed = true;
        }),
      );
    } finally {
      extrasInflight = false;
    }
    return changed;
  }

  async function poll(force: boolean): Promise<void> {
    if (disposed) return;
    if (!enabled()) return disconnect();
    const now = Date.now() / 1000;
    const cadence = Math.max(3, cfg().get<number>("codexPollSeconds", 5));
    if (!force && now < retryAfter) return;
    if (!force && now - lastPoll < cadence) return;
    if (inflight) return;
    inflight = true;
    lastPoll = now;
    let changed = false;
    try {
      const c = cfg();
      const asked = currentClient();
      const next = await asked.refresh({
        now,
        maxAgeSec: c.get<number>("recentScanMaxAgeHours", 6) * 3600,
        hideEndedOlderThanSec: c.get<number>("hideEndedAfterMinutes", 30) * 60,
        showEnded: c.get<boolean>("showEnded", false),
        workspaceCwd: deps.workspaceOnly() ? host.workspaceCwd() : undefined,
        checkHooks: force,
      });
      // Ignore a late response from an executable/provider instance that was
      // disabled or replaced while its request was in flight.
      if (asked === client && enabled()) {
        changed = codexSignature(next) !== codexSignature(snapshot);
        snapshot = next;
        if (next.health.state === "degraded") {
          failures++;
          retryAfter = Date.now() / 1000 + Math.min(300, cadence * 2 ** Math.min(failures - 1, 6));
        } else {
          failures = 0;
          retryAfter = 0;
        }
        if (await pollExtras(now, executable)) changed = true; // only while the connection stands: without one there is no executable
      }
    } finally {
      inflight = false;
    }
    if (!disposed && changed) deps.changed(); // an unchanged poll leaves the redraw to the timer
  }

  return {
    name: "codex",
    enabled,
    refresh: () => (enabled() ? poll(false) : undefined),
    dispose() {
      disposed = true;
      disconnect();
    },
    snapshot: () => snapshot,
    accounts() {
      const others = [...extras.values()].map((x) => x.account);
      return { mainEmail: others.length ? codexAccountEmail() : null, extras: others };
    },
    sessionAccounts: (views, nowMs) =>
      logins.read(
        views.filter((v) => v.provider === "codex"),
        [...(process.env.CODEX_HOME ? [expandHomePath(process.env.CODEX_HOME)] : []), ...extras.keys()],
        nowMs,
      ),
    poll,
    configChanged(changed) {
      lastPoll = 0;
      lastExtrasPoll = 0;
      if (changed("claudeSessionMonitor.enableCodex") || changed("claudeSessionMonitor.codexExecutable")) {
        disconnect();
        snapshot = { sessions: [], usage: null, health: connecting() };
      }
      void poll(true);
    },
  };
}
