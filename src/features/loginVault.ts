/**
 * The stored logins of the Claude accounts (VS Code's SecretStorage, loginScope.ts) as a feature module: read,
 * checked for whose they are, renewed for the accounts that are not signed in, and handed out for a reset claim.
 * Token values are never logged.
 */
import * as path from "path";
import { acquireSwitchLock } from "../accountSwitch";
import { refreshBlocked, tokenFingerprint, withoutNeedsLogin } from "../capture";
import { buildSeedBlob, cliKeepsOwnVault, decidePassiveSource, readCliVault, shouldSeed, writeCliVault } from "../cliVault";
import { MONITOR_DIR, officialUsageFileFor, readAccountsFile, readOfficialSnapshot, writeOfficialSnapshot, type AccountInfo, type AccountsFile } from "../core";
import type { AccountState } from "../kernel/accountState";
import type { ActiveIdentity, ClaudeLogin } from "../kernel/claudeLogin";
import type { Kernel } from "../kernel/features";
import { SEED_HOLDS, fetchProfileAnswer, heldFor, judgeOwner, ownerKey, profileAskable, type OwnerHold, type ProfileAnswer } from "../loginOwner";
import { isOwnLogin, vaultOriginKey, type SecretStore } from "../loginScope";
import { parseJsonObject, refreshOAuth, vaultIdentKey, vaultOauthKey, type OAuthBlob } from "../rotation";
import { switchInstalled } from "../switchPanel";

/** Held by whatever replaces a login, in any window: a switch and a renewal of the same account would each spend its refresh token. */
export const SWITCH_LOCK_FILE = path.join(MONITOR_DIR, "account-switch.lock");

/** What the account features share. Each gets it handed in; none keeps its own copy. */
export interface SharedAccounts {
  accounts: AccountState;
  login: ClaudeLogin; // Claude Code's own login, read only
  logins: SecretStore; // every stored login, under this window's keys
}

export interface LoginVaultDeps extends SharedAccounts {
  usageHeaders(token: string): Record<string, string>; // the usage poll's, for the profile question
  seedHolds: Map<string, OwnerHold>; // accountId -> own login the profile did not confirm for a seed (loginOwner.ts)
}

export interface LoginVault {
  readVaultOauth(id: string): Promise<OAuthBlob | undefined>;
  readOwnLogin(id: string, cli: OAuthBlob | undefined): Promise<OAuthBlob | undefined>;
  storedHere(id: string, own: OAuthBlob, cli: OAuthBlob | undefined): Promise<boolean>;
  askProfile(blob: OAuthBlob | undefined): Promise<ProfileAnswer>;
  seedCli(id: string, own: OAuthBlob): Promise<boolean>;
  seeded(id: string): boolean; // seedCli wrote this account's login in this window
  healNeedsLogin(a: AccountInfo, vault: OAuthBlob): boolean;
  refreshStoredAccount(id: string, oauth: OAuthBlob, force: boolean): Promise<string | undefined>; // `oauth` from readOwnLogin: another computer's login must never be renewed here
  loginStored(id: string): void; // a new login was stored: its last failed refresh no longer counts
  claimCredentials(id: string): Promise<{ token?: string; orgUuid?: string; why: string }>;
}

export function loginVault(kernel: Kernel, deps: LoginVaultDeps): LoginVault {
  const { log } = kernel;
  const { accounts, login, logins, seedHolds } = deps;
  const seededRefreshTokens = new Map<string, string | undefined>(); // accountId -> refresh token last seeded into the CLI vault
  const foreignLogged = new Set<string>(); // ownerKey of the stored logins readOwnLogin turned down, each logged once
  const refreshFailTs = new Map<string, number>(); // accountId -> ms of the last failed refresh

  async function readVaultOauth(id: string): Promise<OAuthBlob | undefined> {
    try {
      return parseJsonObject(await logins.get(vaultOauthKey(id))) as OAuthBlob | undefined;
    } catch {
      return undefined;
    }
  }

  /** True when the stored login `own` of `id` is known to be this computer's (loginScope.ts). */
  async function storedHere(id: string, own: OAuthBlob, cli: OAuthBlob | undefined): Promise<boolean> {
    try {
      return isOwnLogin(own, await logins.get(vaultOriginKey(id)), cli);
    } catch {
      return false;
    }
  }

  /**
   * The stored login of a passive account, to seed, refresh or claim with. With
   * claude-switch, whose vault (`cli`: its entry) every tool on this computer
   * refreshes from, a login not known to be this computer's counts as none: an
   * older build in a remote window left another computer's under the same key.
   * Without claude-switch nothing is seeded and an unmarked login is used as before.
   */
  async function readOwnLogin(id: string, cli: OAuthBlob | undefined): Promise<OAuthBlob | undefined> {
    const own = await readVaultOauth(id);
    if (!own || !switchInstalled() || (await storedHere(id, own, cli))) return own;
    const key = ownerKey(id, own.refreshToken);
    if (!foreignLogged.has(key)) log(`stored login of acct ${id.slice(0, 8)} is not known to be this computer's: not seeded, refreshed or switched to`);
    foreignLogged.add(key);
    return undefined;
  }

  /** Whose login this is, per api/oauth/profile with the usage poll's headers; no request without a live access token. */
  async function askProfile(blob: OAuthBlob | undefined): Promise<ProfileAnswer> {
    if (!blob?.accessToken || !profileAskable(blob, Date.now())) return { uuid: null, reason: "no live access token" };
    return fetchProfileAnswer(deps.usageHeaders(blob.accessToken), (url, init) => fetch(url, init));
  }

  /**
   * Seed gate (2026-11-27, incident 2026-11-26: B's login, vaulted under A, was
   * seeded over A's claude-switch entry and the keeper refreshed it as A). True
   * only when the profile names `id` for the own vault login. An expired login
   * is not asked about (no seed until our own refresh renews it); a login
   * another account owns is refused for good (its own refresh stops too, see
   * refreshStoredAccount); no answer waits 5 min. Never flags needsLogin.
   */
  async function seedOwnerConfirmed(id: string, own: OAuthBlob): Promise<boolean> {
    if (!profileAskable(own, Date.now())) return false;
    const key = ownerKey(id, own.refreshToken);
    if (heldFor(seedHolds.get(id), key, Date.now())) return false;
    const answer = await askProfile(own);
    const j = judgeOwner(seedHolds.get(id), key, id, answer, Date.now(), SEED_HOLDS);
    if (!j.hold) {
      seedHolds.delete(id);
      return true;
    }
    seedHolds.set(id, j.hold);
    if (j.log) {
      log(
        j.verdict === "mismatch"
          ? `cli vault seed refused (acct ${id.slice(0, 8)}): login belongs to acct ${String(answer.uuid).slice(0, 8)}`
          : `cli vault seed postponed (acct ${id.slice(0, 8)}): profile gave no answer (${answer.reason}), asking again in 5 min`,
      );
    }
    return false;
  }

  /**
   * Write an own login (readOwnLogin) the CLI vault lacks into it, once per refresh token and only when the profile
   * confirms whose it is; never without claude-switch or where it captures logins itself. True when written.
   */
  async function seedCli(id: string, own: OAuthBlob): Promise<boolean> {
    if (!switchInstalled() || cliKeepsOwnVault()) return false;
    if (!shouldSeed(seededRefreshTokens.get(id), own.refreshToken) || !(await seedOwnerConfirmed(id, own))) return false;
    let ident: Record<string, unknown> | undefined;
    try {
      ident = parseJsonObject(await logins.get(vaultIdentKey(id)));
    } catch {
      ident = undefined;
    }
    const seeded = await writeCliVault(id, buildSeedBlob(own, ident, Date.now()), log);
    if (seeded) {
      seededRefreshTokens.set(id, own.refreshToken);
      log(`cli vault seeded (acct ${id.slice(0, 8)})`);
    }
    return seeded;
  }

  /** Clear needsLogin once the vault no longer holds the rejected token (another window refreshed it); true when cleared. */
  function healNeedsLogin(a: AccountInfo, vault: OAuthBlob): boolean {
    if (!a.needsLogin || refreshBlocked(a, vault.refreshToken)) return false;
    const f = readAccountsFile(); // fresh read: another window may have written the registry
    accounts.save({ ...f, accounts: f.accounts.map((x) => (x.id === a.id ? withoutNeedsLogin(x) : x)) });
    log(`needsLogin cleared (acct ${a.id.slice(0, 8)}): vault holds a newer refresh token`);
    return true;
  }

  /**
   * Transient failure (429, 5xx, network): retry after the 10-minute backoff.
   * Permanent (invalid_grant) only when the vault STILL holds the token that was
   * sent: otherwise another window rotated the single-use refresh token first.
   * A permanent failure flags needsLogin (+ token fingerprint) so background
   * refresh stops until the vault holds a different token or a new login.
   */
  async function recordRefreshFailure(
    id: string,
    sentRefreshToken: string | undefined,
    r: { permanent: boolean; status: number | null; snippet: string },
  ): Promise<void> {
    const permanent = r.permanent && (await readVaultOauth(id))?.refreshToken === sentRefreshToken;
    const kind = permanent ? "permanent" : r.permanent ? "transient: vault rotated elsewhere" : "transient";
    log(`oauth refresh failed (acct ${id.slice(0, 8)}, ${kind}): HTTP ${r.status ?? "-"} ${r.snippet}`);
    if (!permanent) {
      refreshFailTs.set(id, Date.now());
      return;
    }
    refreshFailTs.delete(id);
    const f = readAccountsFile(); // another window may have a fresher registry
    const flag = { needsLogin: true, needsLoginFp: tokenFingerprint(sentRefreshToken) };
    accounts.save({ ...f, accounts: f.accounts.map((x) => (x.id === id ? { ...x, ...flag } : x)) });
    const cur = accounts.usage.get(id);
    accounts.usage.set(id, { usage: cur?.usage ?? null, stale: true });
  }

  /** The registry another window may have written during a request; this window's copy when the file cannot be read. */
  function knownAccounts(): AccountsFile {
    const disk = readAccountsFile();
    return disk.accounts.length ? disk : accounts.file;
  }

  /**
   * Whether `oauth` is still the stored login of an account that is not signed in, asked under the lock: since it was
   * read another window may have renewed it or switched to it, and its refresh token works once.
   */
  async function stillPassive(id: string, oauth: OAuthBlob): Promise<boolean> {
    if ((await readVaultOauth(id))?.refreshToken !== oauth.refreshToken) return false;
    if ((await login.identity())?.id === id) return false;
    const held = await login.credentials(); // a switch writes the keychain before ~/.claude.json
    return !oauth.refreshToken || (login.failure() !== "timeout" && held?.oauth?.refreshToken !== oauth.refreshToken);
  }

  /**
   * Refresh an INACTIVE account's stored token pair (never the active login:
   * Claude Code owns that one), nor a login the profile gave to another account
   * (seedOwnerConfirmed): refreshing it as this account would rotate the other
   * account's token. Returns the new access token, or undefined on failure (the
   * existing stale/backoff handling then applies).
   */
  async function refreshStoredAccount(id: string, oauth: OAuthBlob, force: boolean): Promise<string | undefined> {
    if (id === accounts.file.activeId) return undefined;
    const entry = accounts.file.accounts.find((x) => x.id === id);
    if (entry && refreshBlocked(entry, oauth.refreshToken)) return undefined; // rejected token still vaulted: wait for a new login
    if (heldFor(seedHolds.get(id), ownerKey(id, oauth.refreshToken), Date.now())?.verdict === "mismatch") return undefined; // another account's login: never refresh it as this one
    const failed = refreshFailTs.get(id);
    if (!force && failed && Date.now() - failed < 10 * 60_000) return undefined;
    const release = acquireSwitchLock(SWITCH_LOCK_FILE);
    if (!release) return undefined; // a switch may be writing this very login: the next poll tries again
    try {
      return (await stillPassive(id, oauth)) ? await renew(id, oauth) : undefined;
    } finally {
      release();
    }
  }

  async function renew(id: string, oauth: OAuthBlob): Promise<string | undefined> {
    const r = await refreshOAuth(oauth, (url, init) => fetch(url, init), Date.now());
    if (!r.ok) {
      await recordRefreshFailure(id, oauth.refreshToken, r);
      return undefined;
    }
    const next = r.blob;
    refreshFailTs.delete(id);
    if (!knownAccounts().accounts.some((x) => x.id === id)) return undefined; // another window forgot it during the request
    try {
      await logins.store(vaultOauthKey(id), JSON.stringify(next));
      await logins.store(`csm.token.${id}`, next.accessToken);
    } catch (e) {
      log("oauth vault store failed: " + String(e));
    }
    const f = knownAccounts();
    accounts.save({
      ...f,
      accounts: f.accounts.map((x) => (x.id === id ? { ...withoutNeedsLogin(x), tokenExpiresAt: next.expiresAt } : x)),
    });
    const file = officialUsageFileFor(id);
    const snap = readOfficialSnapshot(file);
    if (snap?.tokenStale) {
      const { tokenStale: _t, backoffUntil: _b, backoffSec: _s, ...rest } = snap;
      writeOfficialSnapshot(rest, file);
    }
    const cur = accounts.usage.get(id);
    if (cur?.stale) accounts.usage.set(id, { usage: cur.usage, stale: false });
    log(`oauth refreshed (acct ${id.slice(0, 8)})`);
    return next.accessToken;
  }

  /**
   * Token and organization for a reset claim (resets.ts), never refreshed here: the keychain for the active login (read
   * fresh, with the login re-checked after the read), else, also when the keychain is closed to this window, the
   * claude-switch vault (decidePassiveSource; the extension's own vault when the CLI has no file for it).
   */
  async function claimCredentials(id: string): Promise<{ token?: string; orgUuid?: string; why: string }> {
    const activeIdent = async (): Promise<ActiveIdentity | undefined> => {
      const m = await login.identityMtimeMs();
      return m === undefined ? undefined : login.identityAt(m);
    };
    const orgOf = (b: Record<string, unknown> | undefined): string | undefined => (typeof b?.organizationUuid === "string" ? b.organizationUuid : undefined);
    const expired = (at: unknown): boolean => typeof at === "number" && Date.now() > at - 60_000;
    const ident = await activeIdent();
    if (ident?.id === id) {
      const creds = await login.credentials();
      if ((await activeIdent())?.id !== id) return { why: "the active login changed meanwhile" };
      if (creds && expired(creds.expiresAt)) return { why: "token expired · Claude Code refreshes it" };
      if (creds) return { token: creds.token, orgUuid: orgOf(ident.block), why: "" };
      if (!login.closed()) return { why: "no keychain token" };
    }
    const cli = await readCliVault(id, log);
    const own = await readOwnLogin(id, cli?.claudeAiOauth);
    const oauth = decidePassiveSource(own, cli?.claudeAiOauth) === "use-cli" ? cli?.claudeAiOauth : own;
    const token = typeof oauth?.accessToken === "string" ? oauth.accessToken : undefined;
    if (!token) return { why: "no stored token" };
    if (expired(oauth?.expiresAt)) return { why: "token expired · claude-switch keeper refreshes it" };
    let ownIdent: Record<string, unknown> | undefined;
    try {
      ownIdent = parseJsonObject(await logins.get(vaultIdentKey(id)));
    } catch {
      ownIdent = undefined;
    }
    return { token, orgUuid: orgOf(cli?.oauthAccount) ?? orgOf(ownIdent), why: "" };
  }

  return {
    readVaultOauth,
    readOwnLogin,
    storedHere,
    askProfile,
    seedCli,
    seeded: (id) => seededRefreshTokens.has(id),
    healNeedsLogin,
    refreshStoredAccount,
    loginStored: (id) => void refreshFailTs.delete(id),
    claimCredentials,
  };
}
