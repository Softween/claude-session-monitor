/**
 * The Claude usage polls as a kernel feature: the active login every few seconds, the other stored accounts on a
 * slower cadence. All windows share the snapshot files, so together they make about one request per interval.
 */
import { markActive } from "../activeAccount";
import { tokenFingerprint, withoutNeedsLogin } from "../capture";
import { decidePassiveSource, keeperWaiting, readCliVault } from "../cliVault";
import { appendLimitsHistory, officialUsageFileFor, readAccountsFile, readOfficialSnapshot, upsertActiveAccount, writeAccountsFile, writeOfficialSnapshot } from "../core";
import type { OfficialUsage } from "../kernel/accountState";
import type { ActiveIdentity, ClaudeCredentials } from "../kernel/claudeLogin";
import type { Feature, Kernel } from "../kernel/features";
import { liveUsageFail, parseCedarEmber, type CedarEmber } from "../resets";
import { REFRESH_MARGIN_MS, needsRefresh, vaultOauthKey } from "../rotation";
import { installedPanel, mergePanelAccounts, panelFresh, switchInstalled } from "../switchPanel";
import { ACTIVE_429_CAP_SEC, OTHER_429_CAP_SEC, after429, afterRejected, backoffHolds } from "../usageBackoff";
import { claudePlanTier, parseOfficialGauges, type OfficialGauge } from "../view";
import type { LoginVault, SharedAccounts } from "./loginVault";

// No countdown: it froze between panel pushes. Each card shows its reading's age instead (webview readingOld).
const RATE_LIMITED_NOTE = "usage API rate-limited — showing the last successful read, retrying automatically";

type UsageFetch =
  | { ok: true; usage: OfficialUsage; resets: CedarEmber | null } // resets: the cedar_ember block when the request asked for it (usageRequest)
  | { ok: false; status?: number; retryAfterSec?: number };

export interface UsageFeatureDeps extends SharedAccounts {
  vault: Pick<LoginVault, "readOwnLogin" | "seedCli" | "seeded" | "healNeedsLogin" | "refreshStoredAccount">;
  usageRequest(token: string): { url: string; headers: Record<string, string> }; // asks for the limit resets too where they are shown
  storeResets(accountId: string, ts: number, status: CedarEmber): void;
  loginSeen(ident: ActiveIdentity, creds: ClaudeCredentials): Promise<void>; // a good poll of the active login: capture it when it is not stored yet
  polled(gauges: OfficialGauge[]): void; // the active login's new reading: alerts, then the automatic rotation
  changed(): void; // redraw the Usage limits view
}

export interface UsageFeature extends Feature<{ now: number }> {
  note(): string | null; // honest status when the usage API is degraded
  pollUsage(force: boolean): Promise<void>;
  pollOtherAccounts(force: boolean): Promise<void>;
}

export function usageFeature(kernel: Kernel, deps: UsageFeatureDeps): UsageFeature {
  const { allowed, log } = kernel;
  const { claudeEnabled, trackAllAccounts } = kernel.config;
  const cfg = kernel.host.configuration;
  const { accounts, login, logins } = deps;
  let usageNote: string | null = null;
  let lastUsageCheck = 0;
  let usageFetchInflight = false;
  let othersInflight = false;
  let lastOthersCheck = 0;
  let refusedCopy: string | undefined; // fingerprint of a switchCopy() token that got 401/403

  async function fetchOfficialUsage(req: { url: string; headers: Record<string, string> }): Promise<UsageFetch> {
    try {
      const res = await fetch(req.url, {
        headers: req.headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        log(`usage: HTTP ${res.status}`);
        const ra = parseInt(res.headers.get("retry-after") ?? "", 10);
        return { ok: false, status: res.status, retryAfterSec: Number.isFinite(ra) ? ra : undefined };
      }
      const p: unknown = await res.json();
      const gauges = parseOfficialGauges(p);
      if (!gauges.length) {
        log("usage: no gauges in payload");
        return { ok: false };
      }
      return { ok: true, usage: { gauges, ts: Date.now() / 1000 }, resets: parseCedarEmber(p) };
    } catch (e) {
      log("usage: fetch error " + String(e).split("Bearer")[0]); // it quotes a token that makes no valid header
      return { ok: false };
    }
  }

  /**
   * claude-switch's copy of the active login, for a window the keychain is closed to. A refused one is not sent again:
   * claude-switch copies the login anew once Claude Code renewed it. Never renewed here: Claude Code owns that refresh
   * token. The copy has no `oauth`, so the capture does not store it.
   */
  async function switchCopy(): Promise<{ ident: ActiveIdentity; creds: ClaudeCredentials } | undefined> {
    if (!login.closed() || !switchInstalled()) return undefined;
    const mtimeMs = await login.identityMtimeMs();
    const ident = mtimeMs === undefined ? undefined : await login.identityAt(mtimeMs);
    const kept = ident && (await readCliVault(ident.id, log));
    const oauth = kept?.claudeAiOauth;
    if (!ident || kept?.oauthAccount?.accountUuid !== ident.id) return undefined;
    if (!oauth?.accessToken || Date.now() > (oauth.expiresAt ?? 0) || tokenFingerprint(oauth.accessToken) === refusedCopy) return undefined;
    const tier = claudePlanTier(oauth.rateLimitTier, oauth.subscriptionType, kept.oauthAccount.seatTier);
    return { ident, creds: { token: oauth.accessToken, expiresAt: oauth.expiresAt, tier } };
  }

  /**
   * Fetch official usage, coordinated across ALL VS Code windows through the
   * shared snapshot file: adopt fresher results other windows fetched, and
   * fetch ourselves only when the snapshot is stale AND nobody else just tried
   * AND the shared 429 backoff has expired — so the whole fleet stays at ~one
   * request per usagePollSeconds no matter how many windows are open.
   *
   * `force` (manual refresh) bypasses freshness/attempt/backoff throttles and
   * drops the cached keychain token, so switching Claude accounts is picked up
   * immediately.
   */
  async function pollUsage(force: boolean, again = true): Promise<void> {
    if (usageFetchInflight) return;
    const now = Date.now() / 1000;
    const usageEverySec = Math.max(5, cfg().get<number>("usagePollSeconds", 30));
    const snap = readOfficialSnapshot();
    const activeId = accounts.file.activeId ?? null;
    const snapAcct = snap ? accounts.ownerOf(snap) : null;
    if (!force && snap?.gauges.length && snap.ts && snapAcct === activeId && (!accounts.live || accounts.liveAcct !== snapAcct || snap.ts > accounts.live.ts)) {
      accounts.live = { gauges: snap.gauges, ts: snap.ts }; // another window fetched it for this login
      accounts.liveAcct = snapAcct;
      if (activeId) accounts.fails.delete(activeId);
    }
    const inBackoff = !force && !!snap?.backoffUntil && now < snap.backoffUntil;
    if (inBackoff) {
      usageNote = RATE_LIMITED_NOTE;
      if (activeId) accounts.fails.set(activeId, { kind: "rate_limited", httpStatus: 429, until: snap?.backoffUntil });
    } else if (usageNote?.startsWith("usage API rate-limited")) {
      usageNote = null;
    }
    if (!allowed("usagePolls")) {
      if (force) deps.changed();
      return; // observer mode: only what the other windows' polls saved (adopted above on every tick)
    }
    if (force) {
      login.forgetCredentials(); // re-read keychain: the account may have changed
      refusedCopy = undefined;
      usageNote = "refreshing usage from Anthropic…";
    }
    const fresh = !force && !!snap && now - snap.ts < usageEverySec;
    const attempted = !force && !!snap?.attemptTs && now - snap.attemptTs < Math.min(30, usageEverySec);
    if (fresh || inBackoff || attempted) {
      if (force) deps.changed();
      return;
    }

    usageFetchInflight = true;
    let moved = false; // the active login changed during the request
    writeOfficialSnapshot({ ...(snap ?? { gauges: [], ts: 0 }), attemptTs: now });
    if (force) deps.changed(); // show the "refreshing…" note right away
    try {
      const own = await login.credentialsCached();
      const copy = own ? undefined : await switchCopy();
      const creds = own ?? copy?.creds;
      if (!creds) {
        log(`usage: no keychain token (${login.failure()})`);
        if (force)
          usageNote = "not signed in to Claude Code on this Mac (no keychain credentials) — log in, then refresh";
        return;
      }
      const askedId = copy?.ident.id ?? activeId;
      const r = await fetchOfficialUsage(deps.usageRequest(creds.token));
      moved = !!activeId && accounts.file.activeId !== activeId;
      if (moved) return; // the previous login's answer
      if (!r.ok && (r.status === 401 || r.status === 403)) {
        login.forgetCredentials(); // token rotated -> re-read keychain
        if (copy) refusedCopy = tokenFingerprint(creds.token);
        if (askedId) accounts.fails.set(askedId, { kind: "auth", httpStatus: r.status });
      }
      const nowSec = Date.now() / 1000;
      const cur = readOfficialSnapshot() ?? { gauges: [], ts: 0 };
      if (r.ok) {
        // Record which account this usage belongs to: registry entry, per-account
        // snapshot, and (when enabled) the token vault that lets the extension
        // keep refreshing this account after the user logs into another one.
        const ident = copy?.ident ?? (await login.identityOf(creds.token)) ?? { id: "default", email: "this account" };
        accounts.live = r.usage;
        accounts.liveAcct = ident.id;
        usageNote = null;
        writeOfficialSnapshot({ gauges: r.usage.gauges, ts: r.usage.ts, attemptTs: nowSec, acct: ident.id }); // clears backoff
        log(`usage ok${force ? " (manual)" : ""}: ${r.usage.gauges.map((g) => `${g.key}=${Math.round(g.pct)}`).join(" ")}`);
        const reg = upsertActiveAccount(readAccountsFile(), { ...ident, tokenExpiresAt: creds.expiresAt, tier: creds.tier }, nowSec);
        // A fetch that raced an account switch (old token) keeps its usage but must not undo the switch.
        accounts.save(accounts.activeNow && accounts.activeNow.id !== ident.id ? { ...reg, activeId: accounts.activeNow.id } : reg);
        accounts.usage.set(ident.id, { usage: r.usage, stale: false });
        writeOfficialSnapshot({ gauges: r.usage.gauges, ts: r.usage.ts, attemptTs: nowSec }, officialUsageFileFor(ident.id));
        accounts.fails.delete(ident.id);
        if (r.resets) deps.storeResets(ident.id, r.usage.ts, r.resets);
        await deps.loginSeen(ident, creds);
        const g5 = r.usage.gauges.find((g) => g.key === "session");
        const g7 = r.usage.gauges.find((g) => g.key === "weekly");
        appendLimitsHistory({
          src: "ext",
          acct: ident.id,
          fh: g5?.pct ?? null,
          fh_reset: g5?.resetMs ?? null,
          sd: g7?.pct ?? null,
          sd_reset: g7?.resetMs ?? null,
          ts: nowSec,
        });
        deps.polled(r.usage.gauges);
      } else if (r.status === 429) {
        const next = after429(cur, nowSec, r.retryAfterSec, ACTIVE_429_CAP_SEC);
        writeOfficialSnapshot(next);
        usageNote = RATE_LIMITED_NOTE;
        if (askedId) accounts.fails.set(askedId, { kind: "rate_limited", httpStatus: 429, until: next.backoffUntil });
        log(`usage backoff ${next.backoffSec}s (429 #${next.streak429}, retry-after ${r.retryAfterSec ?? "-"})`);
      } else if (force) {
        // Manual refresh with no token / network / gauges: say so honestly.
        usageNote =
          r.status === 401 || r.status === 403
            ? "not signed in to Claude Code, or the token is invalid (re-login, then refresh)"
            : "could not reach the usage API — check network, then refresh";
      }
    } catch (e) {
      log("usage rejected: " + String(e));
    } finally {
      usageFetchInflight = false;
      deps.changed(); // also on the no-credentials early return
      if (moved && again) await pollUsage(true, false); // the switch's own poll found this one running
    }
  }

  /**
   * Background refresh for accounts that are NOT the active login, using their
   * stored tokens — slower cadence than the active poll, per-account snapshot
   * files for cross-window single-flight, and honest staleness marking when a
   * token has expired (Anthropic tokens outlive a logout for a few hours, so
   * right after switching accounts this keeps the other account live).
   */
  async function pollOtherAccounts(force: boolean): Promise<void> {
    if (othersInflight || !trackAllAccounts()) return;
    const activeId = accounts.file.activeId;
    const others = accounts.file.accounts.filter((a) => a.id !== activeId);
    if (!others.length) return;
    othersInflight = true;
    let changed = false;
    try {
      const cadence = Math.max(120, cfg().get<number>("usagePollSeconds", 30) * 2);
      // Without claude-switch its vault is never read, seeded or created: our own refresh keeps passive tokens alive.
      const cliPresent = switchInstalled();
      for (const a0 of others) {
        let a = a0;
        const file = officialUsageFileFor(a.id);
        const snap = readOfficialSnapshot(file);
        const nowSec = Date.now() / 1000;
        const known = accounts.usage.get(a.id);
        if (snap?.gauges.length && snap.ts && (!known?.usage || snap.ts > known.usage.ts)) {
          accounts.usage.set(a.id, { usage: { gauges: snap.gauges, ts: snap.ts }, stale: !!snap.tokenStale });
          accounts.fails.delete(a.id);
          changed = true; // another window fetched it
        }
        if (!allowed("usagePolls")) continue; // observer mode: only what the other windows' polls saved
        const cliBlob = cliPresent ? await readCliVault(a.id, log) : null;
        const cliOauth = cliBlob?.claudeAiOauth;
        let vault = await deps.vault.readOwnLogin(a.id, cliOauth);
        const seatTier = cliOauth ? claudePlanTier(cliOauth.rateLimitTier, cliOauth.subscriptionType, cliBlob?.oauthAccount?.seatTier) : undefined;
        if (seatTier && seatTier !== a.tier && allowed("accountWrites")) {
          // The plan label (and the panel's price order) follows the CLI vault's seat tier, also for never-active logins.
          const f = readAccountsFile();
          accounts.save({ ...f, accounts: f.accounts.map((x) => (x.id === a.id ? { ...x, tier: seatTier } : x)) });
          a = accounts.file.accounts.find((x) => x.id === a.id) ?? a;
          changed = true;
        }
        const source = decidePassiveSource(vault, cliOauth);
        let seeded = false;
        let cliToken: string | undefined;
        if (cliOauth && source === "use-cli") {
          // The CLI keeper owns this token: poll with it and mirror it into our own vault.
          cliToken = cliOauth.accessToken;
          if (vault?.refreshToken !== cliOauth.refreshToken || vault?.accessToken !== cliOauth.accessToken || vault?.expiresAt !== cliOauth.expiresAt) {
            try {
              await logins.store(vaultOauthKey(a.id), JSON.stringify(cliOauth));
              if (cliOauth.accessToken) await logins.store(`csm.token.${a.id}`, cliOauth.accessToken);
            } catch (e) {
              log("oauth vault store failed: " + String(e));
            }
            vault = cliOauth;
            const f = readAccountsFile();
            accounts.save({
              ...f,
              accounts: f.accounts.map((x) => (x.id === a.id ? { ...withoutNeedsLogin(x), tokenExpiresAt: cliOauth.expiresAt } : x)),
            });
            a = accounts.file.accounts.find((x) => x.id === a.id) ?? a;
            changed = true;
          }
        } else if (vault && source === "use-own-and-seed") {
          seeded = await deps.vault.seedCli(a.id, vault);
        }
        // The keeper owns refresh as soon as the CLI vault holds this account; our own refresh stays only for machines without it.
        const keeperOwns = cliPresent && (!!cliOauth || seeded || deps.vault.seeded(a.id));
        if (!keeperOwns && keeperWaiting.delete(a.id)) changed = true; // our own refresh owns it (again): no keeper note
        if (vault && deps.vault.healNeedsLogin(a, vault)) changed = true;
        if (keeperOwns) {
          if (a.needsLogin && source === "use-cli") {
            const f = readAccountsFile();
            accounts.save({ ...f, accounts: f.accounts.map((x) => (x.id === a.id ? withoutNeedsLogin(x) : x)) });
            a = accounts.file.accounts.find((x) => x.id === a.id) ?? a;
          }
          const best = source === "use-cli" ? cliOauth : vault;
          if (typeof best?.expiresAt === "number" && Date.now() > best.expiresAt) {
            if (!keeperWaiting.has(a.id)) log(`acct ${a.id.slice(0, 8)}: tokens expired, waiting for claude-switch keeper`);
            keeperWaiting.add(a.id);
            const cur = accounts.usage.get(a.id);
            if (cur && !cur.stale) accounts.usage.set(a.id, { usage: cur.usage, stale: true });
            changed = true;
            continue;
          }
          if (keeperWaiting.delete(a.id)) changed = true;
        } else if (vault && needsRefresh(vault, Date.now(), REFRESH_MARGIN_MS) && (await deps.vault.refreshStoredAccount(a.id, vault, force))) {
          a = accounts.file.accounts.find((x) => x.id === a.id) ?? a;
          changed = true;
        }
        if (!keeperOwns && a.tokenExpiresAt != null && Date.now() > a.tokenExpiresAt) {
          if (snap && !snap.tokenStale) writeOfficialSnapshot({ ...snap, tokenStale: true }, file);
          const cur = accounts.usage.get(a.id);
          if (cur && !cur.stale) {
            accounts.usage.set(a.id, { usage: cur.usage, stale: true });
            changed = true;
          }
          continue; // token is known-dead: don't burn a request on a guaranteed 401
        }
        const freshEnough = !force && !!snap && nowSec - snap.ts < cadence;
        const attempted = !force && !!snap?.attemptTs && nowSec - snap.attemptTs < Math.min(60, cadence);
        let token: string | undefined = cliToken;
        const readToken = async (): Promise<string | undefined> => {
          try {
            return token ?? (await logins.get(`csm.token.${a.id}`));
          } catch {
            return undefined;
          }
        };
        if (snap?.rejectedFp && !freshEnough && !attempted) token = await readToken(); // a new token for a rejected account is tried at once
        const inBackoff = !force && backoffHolds(snap, nowSec, tokenFingerprint(token));
        if (inBackoff && !liveUsageFail(accounts.fails.get(a.id), nowSec * 1000)) {
          accounts.fails.set(a.id, snap?.tokenStale ? { kind: "auth" } : { kind: "rate_limited", httpStatus: 429, until: snap?.backoffUntil }); // this or another window's poll failed
          changed = true;
        }
        if (freshEnough || attempted || inBackoff) continue;
        token = await readToken();
        if (!token) {
          const cur = accounts.usage.get(a.id);
          if (cur && !cur.stale) {
            accounts.usage.set(a.id, { usage: cur.usage, stale: true });
            changed = true;
          }
          continue;
        }
        writeOfficialSnapshot({ ...(snap ?? { gauges: [], ts: 0 }), attemptTs: nowSec }, file);
        let used = token;
        let r = await fetchOfficialUsage(deps.usageRequest(token));
        if (!r.ok && (r.status === 401 || r.status === 403) && !keeperOwns) {
          const v2 = await deps.vault.readOwnLogin(a.id, cliOauth);
          const t2 = v2 ? await deps.vault.refreshStoredAccount(a.id, v2, true) : undefined;
          if (t2) {
            used = t2;
            r = await fetchOfficialUsage(deps.usageRequest(t2));
          }
        }
        const now2 = Date.now() / 1000;
        const cur2 = readOfficialSnapshot(file) ?? { gauges: [], ts: 0 };
        if (r.ok) {
          accounts.usage.set(a.id, { usage: r.usage, stale: false });
          writeOfficialSnapshot({ gauges: r.usage.gauges, ts: r.usage.ts, attemptTs: now2 }, file);
          accounts.fails.delete(a.id);
          if (r.resets) deps.storeResets(a.id, r.usage.ts, r.resets);
          changed = true;
          log(`usage ok (acct ${a.id.slice(0, 8)}): ${r.usage.gauges.map((g) => `${g.key}=${Math.round(g.pct)}`).join(" ")}`);
        } else if (r.status === 401 || r.status === 403) {
          // Token revoked/expired server-side: keep last-known data, mark stale, and retry
          // after 30 min doubling per rejection up to 4 h; another token is tried at once.
          const next = afterRejected(cur2, now2, tokenFingerprint(used));
          writeOfficialSnapshot(next, file);
          const cur = accounts.usage.get(a.id);
          accounts.usage.set(a.id, { usage: cur?.usage ?? null, stale: true });
          accounts.fails.set(a.id, { kind: "auth", httpStatus: r.status });
          changed = true;
          log(`usage acct ${a.id.slice(0, 8)}: token rejected (${r.status}), #${next.rejectStreak}, next try in ${Math.round(next.backoffSec / 60)} min`);
        } else if (r.status === 429) {
          const next = after429(cur2, now2, r.retryAfterSec, OTHER_429_CAP_SEC);
          writeOfficialSnapshot(next, file);
          accounts.fails.set(a.id, { kind: "rate_limited", httpStatus: 429, until: next.backoffUntil });
          changed = true;
          log(`usage backoff (acct ${a.id.slice(0, 8)}) ${next.backoffSec}s (429 #${next.streak429}, retry-after ${r.retryAfterSec ?? "-"})`);
        }
      }
    } catch (e) {
      log("pollOtherAccounts error: " + String(e));
    } finally {
      othersInflight = false;
    }
    if (changed) deps.changed();
  }

  function refresh({ now }: { now: number }): void {
    if (!claudeEnabled()) return;
    // Official usage poll — coordinated across ALL VS Code windows through the
    // shared snapshot file (see pollUsage).
    if (now - lastUsageCheck > 5) {
      lastUsageCheck = now;
      void pollUsage(false);
    }

    // Non-active accounts: pick up registry changes other windows wrote, then
    // refresh their usage in the background on a slower cadence.
    if (now - lastOthersCheck > 30) {
      lastOthersCheck = now;
      // Without registry writes (observer mode) the login applyActive followed lives in memory only: keep it.
      const disk = readAccountsFile();
      accounts.adopt(accounts.activeNow && !allowed("accountWrites") ? markActive(disk, accounts.activeNow, now) : disk);
      const panel0 = installedPanel();
      if (panelFresh(panel0, Date.now())) {
        const merged = mergePanelAccounts(accounts.file, panel0);
        if (merged !== accounts.file) {
          accounts.adopt(merged);
          if (allowed("accountWrites")) writeAccountsFile(accounts.file);
        }
      }
      void pollOtherAccounts(false);
    }
  }

  return { name: "limits usage", refresh, note: () => usageNote, pollUsage: (force) => pollUsage(force), pollOtherAccounts };
}
