/**
 * Login capture (pure decisions in ../capture.ts) as a kernel feature: the login Claude Code uses is stored for
 * later switches, on every tick it changed, independent of the usage API and its 429 backoff. The keychain is
 * read only on a change and every 60 s.
 */
import { waitForSwitchLock } from "../accountSwitch";
import { CAPTURE_MOVE_SETTLE_MS, CAPTURE_SETTLE_MS, classifyIdentityChange, decideCapture, settleCapture, type PendingCapture } from "../capture";
import { readAccountsFile, upsertActiveAccount } from "../core";
import type { ActiveIdentity, ClaudeCredentials } from "../kernel/claudeLogin";
import type { Feature, Kernel } from "../kernel/features";
import { CAPTURE_HOLDS, heldFor, judgeOwner, ownerKey, type OwnerHold } from "../loginOwner";
import { vaultIdentKey, vaultOauthKey, type OAuthBlob } from "../rotation";
import { SWITCH_LOCK_FILE, type LoginVault, type SharedAccounts } from "./loginVault";

export interface CaptureFeatureDeps extends SharedAccounts {
  vault: Pick<LoginVault, "readVaultOauth" | "storedHere" | "askProfile" | "loginStored">;
  switching(): boolean; // an account switch is writing the keychain and ~/.claude.json
}

export interface CaptureFeature extends Feature<{ now: number }> {
  capture(force: boolean): Promise<void>;
  /** A usage poll read this login: when it is not stored yet, the next tick captures it (fresh reads and settle window). */
  seen(ident: ActiveIdentity, creds: ClaudeCredentials): Promise<void>;
}

export function captureFeature(kernel: Kernel, deps: CaptureFeatureDeps): CaptureFeature {
  const { allowed, log } = kernel;
  const { claudeEnabled, trackAllAccounts } = kernel.config;
  const { accounts, login, logins, vault } = deps;
  let captureInflight = false;
  let captureForceQueued = false; // a forced capture arrived mid-pass: the next pass runs forced
  let captureRetry = false; // fresh keychain read wanted on the next tick (failed store, mid-read switch, usage-poll nudge)
  let captureFails = 0; // consecutive failed stores: only the first one schedules that retry
  let captureMidReadRetried = false; // the account changed during the last keychain read and was re-read once
  let captureMtimeMs: number | undefined; // ~/.claude.json mtime seen on the last tick
  let captureIdent: ActiveIdentity | undefined; // its parsed oauthAccount (change probe only)
  let captureKcTs = 0; // ms of the capture loop's last fresh keychain read
  let captureDirty = false; // oauthAccount edited (same account) since that read: read within 5 s
  let capturePending: PendingCapture | null = null; // changed login waiting out the settle window
  let captureHold: OwnerHold | null = null; // last settled pair the profile did not confirm, and until when it is not asked again

  /** Other accounts whose vaulted blob holds this refresh token (stale data or an earlier mismatched pair). */
  async function vaultOwners(id: string, refreshToken: string | undefined): Promise<string[]> {
    if (!refreshToken) return [];
    const owners: string[] = [];
    for (const a of readAccountsFile().accounts) {
      if (a.id !== id && (await vault.readVaultOauth(a.id))?.refreshToken === refreshToken) owners.push(a.id);
    }
    return owners;
  }

  /** True when the keychain blob differs from what is vaulted for this identity, or what is vaulted lacks this computer's mark. */
  async function captureWanted(ident: ActiveIdentity, creds: ClaudeCredentials): Promise<boolean> {
    if (!trackAllAccounts()) return false;
    const stored = await vault.readVaultOauth(ident.id);
    const vaulted = stored && (await vault.storedHere(ident.id, stored, undefined)) ? stored : null;
    return decideCapture({ identity: ident, keychain: creds.oauth ?? null, vaulted }) === "store";
  }

  /**
   * Write a settled login under `ident.id`. The pair held for the settle window
   * (30 s when `owners` is non-empty) and the profile named `ident.id` for it
   * (captureOwnerConfirmed), so the same refresh token vaulted under another id
   * is moved here (that id's entries are deleted). False when a store failed.
   */
  async function writeVault(ident: ActiveIdentity, creds: ClaudeCredentials, owners: string[]): Promise<boolean> {
    const rt = creds.oauth?.refreshToken;
    try {
      await logins.store(`csm.token.${ident.id}`, creds.token);
      await logins.store(vaultOauthKey(ident.id), JSON.stringify(creds.oauth));
      if (ident.block) await logins.store(vaultIdentKey(ident.id), JSON.stringify(ident.block));
      for (const other of owners) {
        if ((await vault.readVaultOauth(other))?.refreshToken !== rt) continue;
        await logins.delete(vaultOauthKey(other));
        await logins.delete(vaultIdentKey(other));
        await logins.delete(`csm.token.${other}`);
        log(`capture: moved vault entry from ${other.slice(0, 8)} to ${ident.id.slice(0, 8)} after a 30 s settle`);
      }
    } catch (e) {
      log(`capture: vault store failed (acct ${ident.id.slice(0, 8)}): ${String(e)}`);
      return false;
    }
    return true;
  }

  /**
   * Capture gate (2026-11-27, incident 2026-11-26: a failed switch rollback left
   * B's login in the keychain while ~/.claude.json named A, and the 30 s settle
   * vaulted it under A). True only when the profile names `ident.id` for the
   * keychain login. Another account: not asked again for 5 min; no answer: 60 s;
   * each logged once per (account, refresh token) pair.
   */
  async function captureOwnerConfirmed(ident: ActiveIdentity, login: OAuthBlob | undefined): Promise<boolean> {
    const key = ownerKey(ident.id, login?.refreshToken);
    if (heldFor(captureHold, key, Date.now())) return false;
    const answer = await vault.askProfile(login);
    const j = judgeOwner(captureHold, key, ident.id, answer, Date.now(), CAPTURE_HOLDS);
    captureHold = j.hold;
    if (j.hold && j.log) {
      log(
        j.verdict === "mismatch"
          ? `capture: keychain login belongs to acct ${String(answer.uuid).slice(0, 8)} while ~/.claude.json names ${ident.id.slice(0, 8)}: not vaulted`
          : `capture: could not confirm whose login the keychain holds (acct ${ident.id.slice(0, 8)}, ${answer.reason}): not vaulted, asking again in 60 s`,
      );
    }
    return !j.hold;
  }

  /**
   * The one code path that vaults the active login. Takes a pair read FRESH on
   * this tick (keychain + ~/.claude.json), stores only once the settle window
   * confirmed the pair (3 s; 30 s when the token would move from another id)
   * AND the profile named this account for the login (captureOwnerConfirmed;
   * "unconfirmed" otherwise: nothing stored or deleted, not a store failure),
   * then records the account in the registry (which clears needsLogin).
   */
  async function vaultActiveLogin(ident: ActiveIdentity, creds: ClaudeCredentials): Promise<"stored" | "skipped" | "waiting" | "unconfirmed" | "failed"> {
    if (!(await captureWanted(ident, creds))) {
      capturePending = null;
      return "skipped";
    }
    const rt = creds.oauth?.refreshToken;
    const owners = await vaultOwners(ident.id, rt);
    const minMs = owners.length ? CAPTURE_MOVE_SETTLE_MS : CAPTURE_SETTLE_MS;
    const settle = settleCapture(capturePending, { accountUuid: ident.id, refreshToken: rt }, Date.now(), minMs);
    capturePending = settle.pending;
    if (settle.action === "wait") return "waiting";
    if (!(await captureOwnerConfirmed(ident, creds.oauth))) return "unconfirmed";
    const release = await waitForSwitchLock(SWITCH_LOCK_FILE); // no switch may store a newer login between the last check and the store
    if (!release) return "unconfirmed";
    try {
      return await storeConfirmed(ident, creds, owners);
    } finally {
      release();
    }
  }

  async function storeConfirmed(ident: ActiveIdentity, creds: ClaudeCredentials, owners: string[]): Promise<"stored" | "unconfirmed" | "failed"> {
    const mtimeMs = await login.identityMtimeMs();
    const current = mtimeMs === undefined ? undefined : await login.identityAt(mtimeMs);
    const moved = current?.id !== ident.id; // another login while the profile was asked: this one is still kept for later
    // A switch, here or in another window, stores the login it replaces itself, maybe with a newer token.
    if (deps.switching() || !(await captureWanted(ident, creds))) return "unconfirmed";
    if (!(await writeVault(ident, creds, owners))) return "failed";
    vault.loginStored(ident.id);
    const disk = readAccountsFile();
    const next = upsertActiveAccount(disk, { id: ident.id, email: ident.email, tokenExpiresAt: creds.expiresAt, tier: creds.tier }, Date.now() / 1000);
    accounts.save(moved ? { ...next, activeId: disk.activeId } : next);
    log(`capture: vaulted login (acct ${ident.id.slice(0, 8)})`);
    return "stored";
  }

  /**
   * Follow ~/.claude.json through its mtime (parse only on change). True when
   * the logged-in account changed; an edited oauthAccount of the same account
   * marks captureDirty; unrelated rewrites (every few seconds) change nothing.
   */
  async function noteClaudeJson(mtimeMs: number | undefined): Promise<boolean> {
    if (mtimeMs === captureMtimeMs) return false;
    captureMtimeMs = mtimeMs;
    const ident = mtimeMs === undefined ? undefined : await login.identityAt(mtimeMs);
    const change = classifyIdentityChange(captureIdent, ident);
    captureIdent = ident;
    if (change === "block") captureDirty = true;
    return change === "account";
  }

  /** Read keychain then ~/.claude.json fresh (never mtime-cached) and hand the pair to vaultActiveLogin. */
  async function captureFreshPair(now: number): Promise<void> {
    const before = captureIdent;
    const creds = before ? await login.credentials() : undefined;
    const ident = creds ? await login.identity() : undefined;
    if (!creds || !ident) {
      capturePending = null;
      return;
    }
    login.keepCredentials(creds, now / 1000);
    if (ident.id !== before?.id && !captureMidReadRetried) {
      captureMidReadRetried = true; // account switched during the keychain read: re-read once on the next tick
      captureRetry = true;
      return;
    }
    captureMidReadRetried = false;
    const res = await vaultActiveLogin(ident, creds);
    if (res === "stored" || res === "skipped") captureFails = 0;
    else if (res === "failed" && ++captureFails === 1) captureRetry = true; // retry once on the next tick
  }

  /**
   * Called every tick: stat ~/.claude.json; when the account or its oauthAccount
   * changed, a settle confirmation is due, or 60 s passed, read the login fresh
   * (captureFreshPair), so a /login is captured even while the usage API is
   * rate-limited.
   */
  async function captureActiveLogin(force: boolean): Promise<void> {
    if (!allowed("accountWrites") || deps.switching() || !trackAllAccounts() || process.platform !== "darwin") return;
    if (captureInflight) {
      if (force) captureForceQueued = true; // don't drop a manual refresh: the next pass runs forced
      return;
    }
    captureInflight = true;
    try {
      const forced = force || captureForceQueued;
      captureForceQueued = false;
      const now = Date.now();
      const uuidChanged = await noteClaudeJson(await login.identityMtimeMs());
      if (uuidChanged) login.forgetCredentials(); // another login: drop the 300 s keychain cache
      const retry = captureRetry;
      captureRetry = false;
      const confirm = !!capturePending && now - capturePending.observedAt >= capturePending.holdMs;
      const stale = (captureDirty && now - captureKcTs >= 5_000) || now - captureKcTs >= 60_000;
      if (!(forced || uuidChanged || retry || confirm || stale)) return;
      captureKcTs = now;
      captureDirty = false;
      await captureFreshPair(now);
    } catch (e) {
      log("capture error: " + String(e));
    } finally {
      captureInflight = false;
    }
  }

  return {
    name: "limits login capture",
    refresh: () => {
      if (claudeEnabled()) void captureActiveLogin(false);
    },
    capture: captureActiveLogin,
    seen: async (ident, creds) => {
      if (await captureWanted(ident, creds)) captureRetry = true;
    },
  };
}
