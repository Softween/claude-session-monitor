/**
 * What this window knows of the Claude accounts, handed to every feature that reads or changes it: the
 * registry (accounts.json, shared by all windows), the active login, and each account's last usage reading.
 * Every account seen as the active login is remembered, and the usage panel shows them all at once.
 */
import { newerUsage, snapshotAccount, usageForActive, type ActiveCandidate } from "../activeAccount";
import { officialUsageFileFor, readAccountsFile, readOfficialSnapshot, writeAccountsFile, type AccountsFile } from "../core";
import type { UsageFail } from "../resets";
import { excludedEmails, installedPanel } from "../switchPanel";
import { accountPillLabels, claudePlanLabel, type AccountView, type OfficialGauge } from "../view";
import type { Kernel } from "./features";

export interface OfficialUsage {
  gauges: OfficialGauge[];
  ts: number; // epoch s
}

/** Which account the limits payload should describe, plus the pills to render. */
export interface AccountCtx {
  accounts: AccountView[]; // [] when fewer than 2 accounts are known
  selectedId: string | null;
  activeId: string | null;
  selectedStale: boolean;
}

type Snapshot = NonNullable<ReturnType<typeof readOfficialSnapshot>>;

export class AccountState {
  private registry: AccountsFile = readAccountsFile();
  private activeChangedAtMs = 0; // when this window last saw activeId move (attributes snapshots of older builds)
  readonly usage = new Map<string, { usage: OfficialUsage | null; stale: boolean }>();
  readonly fails = new Map<string, UsageFail>(); // accountId -> how its latest usage poll failed (a good poll clears it; a rate limit also ends with its backoff)
  live: OfficialUsage | null = null; // the active login's poll (features/usage.ts)
  liveAcct: string | null = null; // account `live` was fetched for (the active card only shows its own)
  activeNow: ActiveCandidate | undefined; // the last resolved active login (features/activeAccount.ts)

  /** Boot from the shared snapshots so gauges render immediately (with an honest "updated Xs ago" age) even before the first live fetch succeeds. */
  constructor(private readonly config: Kernel["config"]) {
    const bootSnap = readOfficialSnapshot();
    if (bootSnap?.gauges.length && bootSnap.ts) {
      this.live = { gauges: bootSnap.gauges, ts: bootSnap.ts };
      this.liveAcct = this.ownerOf(bootSnap);
    }
    for (const a of this.registry.accounts) {
      const s = readOfficialSnapshot(officialUsageFileFor(a.id));
      if (s?.gauges.length && s.ts) this.usage.set(a.id, { usage: { gauges: s.gauges, ts: s.ts }, stale: !!s.tokenStale });
    }
  }

  /** The registry as this window last read or wrote it. */
  get file(): AccountsFile {
    return this.registry;
  }

  /** Adopt a registry state; every path that moves activeId goes through here, so the change time is never stale. */
  adopt(next: AccountsFile): void {
    if (next.activeId !== this.registry.activeId) this.activeChangedAtMs = Date.now();
    this.registry = next;
  }

  /** Adopt a registry state and write it for the other windows. */
  save(next: AccountsFile): void {
    this.adopt(next);
    writeAccountsFile(next);
  }

  /** The account the shared usage snapshot belongs to. */
  ownerOf(snap: Snapshot): string | null {
    const activeId = this.registry.activeId ?? null;
    const own = activeId && !snap.acct ? readOfficialSnapshot(officialUsageFileFor(activeId)) : undefined;
    return snapshotAccount(snap, activeId, this.activeChangedAtMs, own);
  }

  /** Newest usage reading held for any account (epoch seconds), or undefined before the first one. */
  newestReadingSec(): number | undefined {
    let best = this.live?.ts ?? 0;
    for (const { usage } of this.usage.values()) if (usage && usage.ts > best) best = usage.ts;
    return best > 0 ? best : undefined;
  }

  /** The active login's usage for the panel, the status bar and auto-resume: the newer of its live poll and its last per-account fetch. */
  activeUsage(): OfficialUsage | null {
    return usageForActive(this.registry.activeId ?? null, { usage: this.live, acct: this.liveAcct }, this.usage);
  }

  /**
   * Resolve the account list the panel renders (one card each) and the active
   * login, whose gauges drive the burn-rate ETA and history.
   */
  current(): AccountCtx & { usage: OfficialUsage | null } {
    const activeId = this.registry.activeId ?? null;
    const track = this.config.trackAllAccounts();
    // Mirror the live poll into the active card, unless a background poll (any window) fetched this account more recently.
    const own = activeId ? this.usage.get(activeId)?.usage ?? null : null;
    if (activeId && this.live && this.liveAcct === activeId && newerUsage(this.live, own) === this.live) this.usage.set(activeId, { usage: this.live, stale: false });
    const selId = activeId;
    const list = track ? this.registry.accounts : this.registry.accounts.filter((a) => a.id === activeId);
    const labels = accountPillLabels(list.map((a) => a.email));
    const skip = excludedEmails(installedPanel()); // claude-switch's skip boxes: no automatic pick (best, Rotate, auto-rotate) lands on one
    const accounts: AccountView[] = list.map((a, i) => {
      const e = this.usage.get(a.id);
      return {
        id: a.id,
        email: a.email,
        label: labels[i],
        active: a.id === activeId,
        selected: a.id === selId,
        ts: e?.usage?.ts ?? null,
        gauges: (e?.usage?.gauges ?? []).map((g) => ({ key: g.key, label: g.label, pct: g.pct, resetMs: g.resetMs })),
        plan: this.config.planLabelFor(a.email) ?? claudePlanLabel(a.tier),
        stale:
          a.id === activeId
            ? false
            : (e?.stale ?? false) || a.needsLogin === true || (a.tokenExpiresAt != null && Date.now() > a.tokenExpiresAt),
        needsLogin: a.id !== activeId && a.needsLogin === true,
        excluded: skip.has(a.email.toLowerCase()),
      };
    });
    return {
      accounts: accounts.length > 1 ? accounts : [],
      selectedId: selId,
      activeId,
      selectedStale: accounts.find((v) => v.id === selId)?.stale ?? false,
      usage: this.activeUsage(),
    };
  }
}
