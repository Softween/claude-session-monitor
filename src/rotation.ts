// Account rotation: pure logic (no vscode imports) so it is unit-testable.
// Claude Code owns the ACTIVE login (keychain item "Claude Code-credentials" +
// ~/.claude.json oauthAccount). The extension vaults a snapshot of every login
// it has seen, keeps the inactive ones alive by refreshing their tokens, and can
// swap the active login by rewriting those two places.

import { classifyRefreshFailure } from "./capture";
import { profileAskable } from "./loginOwner";

export const KEYCHAIN_SERVICE = "Claude Code-credentials";
export const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

export const REFRESH_MARGIN_MS = 5 * 60_000; // background refresh when this close to expiry
export const SWITCH_REFRESH_MARGIN_MS = 2 * 60_000; // refresh the target before a switch
export const AUTO_ROTATE_DEBOUNCE_MS = 10 * 60_000;
export const AUTO_ROTATE_MARGIN_POINTS = 20;

export type OAuthBlob = Record<string, unknown> & {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
};

export interface RotationAccount {
  id: string;
  stale: boolean;
  excluded?: boolean; // claude-switch's skip box: never an automatic pick
  gauges: { key: string; pct: number | null; resetMs: number | null }[];
}

export const vaultOauthKey = (id: string): string => `csm.oauth.${id}`;
export const vaultIdentKey = (id: string): string => `csm.ident.${id}`;

/** Lowest remaining headroom (100 - pct) across the account's gauges; null when it has no data. */
export function accountScore(a: Pick<RotationAccount, "gauges">): number | null {
  const pcts = a.gauges.map((g) => g.pct).filter((p): p is number => typeof p === "number" && Number.isFinite(p));
  if (!pcts.length) return null;
  return Math.min(...pcts.map((p) => 100 - p));
}

/** Reset time of the account's most-used gauge (the one that limits it); Infinity when unknown. */
function limitingReset(a: Pick<RotationAccount, "gauges">): number {
  let best: { pct: number; resetMs: number | null } | undefined;
  for (const g of a.gauges) {
    if (typeof g.pct !== "number") continue;
    if (!best || g.pct > best.pct) best = { pct: g.pct, resetMs: g.resetMs };
  }
  return best?.resetMs ?? Infinity;
}

/** Highest score wins (stale, skipped and no-data accounts excluded); tie -> earliest reset of its most-used gauge. */
export function pickBestAccount<T extends RotationAccount>(views: T[]): T | undefined {
  let best: T | undefined;
  let bestScore = -Infinity;
  for (const v of views) {
    if (v.stale || v.excluded) continue;
    const s = accountScore(v);
    if (s == null) continue;
    if (best === undefined || s > bestScore || (s === bestScore && limitingReset(v) < limitingReset(best))) {
      best = v;
      bestScore = s;
    }
  }
  return best;
}

export interface AutoRotateCfg {
  autoRotate: boolean;
  rotateAtPercent: number;
}

/** Auto-rotate only when the active account is nearly spent, a clearly better one exists, and not within 10 min of the last switch. */
export function shouldAutoRotate(
  active: RotationAccount | undefined,
  best: RotationAccount | undefined,
  cfg: AutoRotateCfg,
  lastSwitchTs: number,
  now: number,
): boolean {
  if (!cfg.autoRotate || !active || !best || best.id === active.id) return false;
  const activeScore = accountScore(active);
  const bestScore = accountScore(best);
  if (activeScore == null || bestScore == null) return false;
  if (100 - activeScore < cfg.rotateAtPercent) return false;
  if (bestScore - activeScore < AUTO_ROTATE_MARGIN_POINTS) return false;
  return now - lastSwitchTs >= AUTO_ROTATE_DEBOUNCE_MS;
}

/** "weekly 37% · session 6% left" — remaining headroom for the two main windows. */
export function remainingSummary(gauges: { key: string; pct: number | null }[]): string {
  const parts: string[] = [];
  for (const key of ["weekly", "session"]) {
    const g = gauges.find((x) => x.key === key);
    if (g && typeof g.pct === "number") parts.push(`${key} ${Math.max(0, Math.round(100 - g.pct))}%`);
  }
  return parts.length ? `${parts.join(" · ")} left` : "no usage data yet";
}

/** Keychain JSON with only claudeAiOauth replaced (mcpOAuth etc. preserved). */
export function buildKeychainPayload(existingJson: string, newOauth: OAuthBlob): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(existingJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
  } catch {
    /* unreadable existing item: write a fresh payload */
  }
  return JSON.stringify({ ...base, claudeAiOauth: newOauth });
}

export function needsRefresh(oauth: OAuthBlob, nowMs: number, marginMs: number): boolean {
  return typeof oauth.expiresAt !== "number" || oauth.expiresAt - nowMs <= marginMs;
}

/** Map a token-endpoint response onto the stored oauth blob; undefined when it has no access token. */
export function parseRefreshResponse(body: unknown, prev: OAuthBlob, nowMs: number): OAuthBlob | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  if (typeof b.access_token !== "string" || !b.access_token) return undefined;
  if (typeof b.expires_in !== "number" || !Number.isFinite(b.expires_in)) return undefined;
  const next: OAuthBlob = {
    ...prev,
    accessToken: b.access_token,
    refreshToken: typeof b.refresh_token === "string" && b.refresh_token ? b.refresh_token : prev.refreshToken,
    expiresAt: nowMs + b.expires_in * 1000,
  };
  if (typeof b.scope === "string" && b.scope.trim()) next.scopes = b.scope.trim().split(/\s+/);
  if (typeof b.refresh_token_expires_in === "number" && Number.isFinite(b.refresh_token_expires_in)) {
    next.refreshTokenExpiresAt = nowMs + b.refresh_token_expires_in * 1000;
  }
  return next;
}

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<HttpResponseLike>;

/** `permanent` = the grant itself was rejected (needs a new login); `snippet` never carries token values. */
export type RefreshResult =
  | { ok: true; blob: OAuthBlob & { accessToken: string } }
  | { ok: false; permanent: boolean; status: number | null; snippet: string };

/** First 120 chars of an error body, with anything token-shaped (sk-ant-…, any 24+ char opaque run) masked. */
function bodySnippet(body: string): string {
  return body
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** Refresh an oauth blob the way the Claude CLI does: JSON POST with client_id and the granted scopes. */
export async function refreshOAuth(oauth: OAuthBlob, fetchFn: FetchLike, nowMs: number): Promise<RefreshResult> {
  if (!oauth.refreshToken) return { ok: false, permanent: true, status: null, snippet: "no refresh token stored" };
  const body: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: oauth.refreshToken,
    client_id: OAUTH_CLIENT_ID,
  };
  if (Array.isArray(oauth.scopes) && oauth.scopes.length) body.scope = oauth.scopes.join(" ");
  try {
    const res = await fetchFn(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      const permanent = classifyRefreshFailure(res.status, raw) === "permanent";
      return { ok: false, permanent, status: res.status, snippet: bodySnippet(raw) };
    }
    const blob = parseRefreshResponse(await res.json(), oauth, nowMs);
    if (!blob?.accessToken) return { ok: false, permanent: false, status: res.status, snippet: "token response without access_token" };
    return { ok: true, blob: { ...blob, accessToken: blob.accessToken } };
  } catch (e) {
    return { ok: false, permanent: false, status: null, snippet: bodySnippet(String(e)) };
  }
}

export function parseJsonObject(s: string | undefined): Record<string, unknown> | undefined {
  if (!s) return undefined;
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export interface SwitchDeps {
  /** Takes the cross-window switch lock (accountSwitch.ts); its release, or null while another switch or a renewal holds it. */
  lock(): (() => void) | null | Promise<(() => void) | null>;
  readKeychain(): Promise<string | undefined>;
  writeKeychain(json: string): Promise<void>;
  getSecret(key: string): Promise<string | undefined>;
  setSecret(key: string, value: string): Promise<void>;
  readClaudeJson(): Promise<string | undefined>;
  writeClaudeJson(text: string): Promise<void>; // must be atomic (temp file + rename)
  /** The account a login belongs to according to its profile; null when the profile does not say. */
  ownerOf(login: OAuthBlob): Promise<string | null>;
  fetchFn: FetchLike;
  now(): number;
}

export type SwitchResult =
  | { ok: true; email: string; refreshed?: OAuthBlob }
  | { ok: false; error: string; busy?: true }; // busy: the lock was held, nothing was read

/** The active login as read now: the keychain item, ~/.claude.json, and the account they name. */
interface ActiveLogin {
  kcRaw: string;
  claudeJson: Record<string, unknown>;
  id?: string;
  oauth: unknown;
  ident?: Record<string, unknown>;
}

async function readActiveLogin(deps: SwitchDeps): Promise<ActiveLogin | undefined> {
  const kcRaw = await deps.readKeychain();
  const kc = parseJsonObject(kcRaw);
  const claudeJson = parseJsonObject(await deps.readClaudeJson());
  if (!kcRaw || !kc || !claudeJson) return undefined;
  const ident = claudeJson.oauthAccount as Record<string, unknown> | undefined;
  const id = ident && typeof ident.accountUuid === "string" ? ident.accountUuid : undefined;
  return { kcRaw, claudeJson, id, oauth: kc.claudeAiOauth, ident };
}

/** Vault the login so it can be switched back to. */
async function vaultLogin(deps: SwitchDeps, login: ActiveLogin): Promise<void> {
  if (!login.id || !login.oauth || typeof login.oauth !== "object" || !login.ident) return;
  await deps.setSecret(vaultOauthKey(login.id), JSON.stringify(login.oauth));
  await deps.setSecret(vaultIdentKey(login.id), JSON.stringify(login.ident));
}

interface OwnedLogin {
  login: ActiveLogin;
  owner: string | null; // null: nobody could say (an expired login)
}

/** Whose login this is: the account its profile names or, without an answer, the one whose stored login has the same refresh token. */
async function askOwner(deps: SwitchDeps, login: ActiveLogin, targetId: string): Promise<string | null> {
  const oauth = login.oauth as OAuthBlob;
  const named = await deps.ownerOf(oauth);
  if (named || !oauth.refreshToken) return named;
  for (const id of [targetId, login.id!]) {
    if (parseJsonObject(await deps.getSecret(vaultOauthKey(id)))?.refreshToken === oauth.refreshToken) return id;
  }
  return null;
}

/** Whether the login may be filed under the account ~/.claude.json names. */
const namedRight = (l: OwnedLogin): boolean => l.owner === null || l.owner === l.login.id;
const sameLogin = (a: ActiveLogin, b: ActiveLogin): boolean => a.id === b.id && JSON.stringify(a.oauth) === JSON.stringify(b.oauth);

/**
 * The active login as read now, once its owner was asked: a login that changed since `known` (or during the question)
 * is asked about again, so the caller always files the newest one. An error when it belongs to a third account, or
 * may do so: filed under the one ~/.claude.json names it would replace that one's login and be renewed as it.
 */
async function ownedLogin(deps: SwitchDeps, targetId: string, known?: OwnedLogin): Promise<OwnedLogin | { error: string }> {
  for (let asked = 0; asked <= 3; asked++) {
    const login = await readActiveLogin(deps);
    if (!login) return { error: "could not read the current Claude Code login" };
    if (known && sameLogin(known.login, login)) return { login, owner: known.owner };
    const fileable = !!login.id && !!login.oauth && typeof login.oauth === "object";
    const owner = fileable ? await askOwner(deps, login, targetId) : null;
    if (owner && owner !== login.id && owner !== targetId) {
      return { error: "the keychain holds the login of another account than ~/.claude.json names. Log in once with the account you want (claude /login)" };
    }
    if (fileable && !owner && profileAskable(login.oauth as OAuthBlob, deps.now())) {
      return { error: "could not confirm whose login Claude Code uses right now. Try again in a moment, or log in once with the account you want (claude /login)" };
    }
    known = { login, owner };
  }
  return { error: "the Claude Code login is changing right now. Try again in a moment" };
}

/** The target's login when the keychain already holds one: a switch that only got that far, or a /login. */
const heldLogin = (l: OwnedLogin, targetId: string): OAuthBlob | undefined => (l.owner === targetId ? (l.login.oauth as OAuthBlob) : undefined);
const newerLogin = (a: OAuthBlob | undefined, b: OAuthBlob | undefined): OAuthBlob | undefined => ((a?.expiresAt ?? 0) > (b?.expiresAt ?? 0) ? a : b);

/**
 * Swap the active Claude Code login, under the cross-window switch lock. Steps:
 * snapshot the current login into the vault (not when its profile names another
 * account: it would be filed, and later renewed, under the wrong one), load the target, refresh it when
 * about to expire, rewrite the keychain (only claudeAiOauth) and ~/.claude.json
 * (only oauthAccount) from reads taken right before the writes.
 */
export async function performSwitch(deps: SwitchDeps, targetId: string, targetEmail: string): Promise<SwitchResult> {
  const release = await deps.lock();
  if (!release) return { ok: false, busy: true, error: "another account switch or a token renewal is running. Try again in a moment" };
  try {
    return await switchLocked(deps, targetId, targetEmail);
  } finally {
    release();
  }
}

async function switchLocked(deps: SwitchDeps, targetId: string, targetEmail: string): Promise<SwitchResult> {
  // 1) snapshot the current active login so it can be switched back to.
  const first = await ownedLogin(deps, targetId);
  if ("error" in first) return { ok: false, error: first.error };
  if (namedRight(first)) await vaultLogin(deps, first.login);
  if (first.login.id === targetId) return { ok: true, email: targetEmail };

  // 2) load the target. After a switch that only got as far as the keychain, the login there may be newer than the stored one.
  const stored = parseJsonObject(await deps.getSecret(vaultOauthKey(targetId))) as OAuthBlob | undefined;
  const tOauth = newerLogin(heldLogin(first, targetId), stored);
  const tIdent = parseJsonObject(await deps.getSecret(vaultIdentKey(targetId)));
  if (!tOauth || !tIdent || !tOauth.accessToken) {
    return { ok: false, error: "Log in once with this account so its token is captured" };
  }

  // 3) refresh when about to expire.
  let oauth = tOauth;
  let refreshed: OAuthBlob | undefined;
  if (needsRefresh(tOauth, deps.now(), SWITCH_REFRESH_MARGIN_MS)) {
    const rr = await refreshOAuth(tOauth, deps.fetchFn, deps.now());
    if (!rr.ok) return { ok: false, error: "this account's token expired and could not be refreshed — run /login with it" };
    refreshed = rr.blob;
    oauth = refreshed;
    await deps.setSecret(vaultOauthKey(targetId), JSON.stringify(oauth));
  }

  // 4) keychain, then 5) ~/.claude.json, from reads taken now: a running CLI may
  // have refreshed its token or rewritten ~/.claude.json while step 3 waited on
  // the network. That fresh login is vaulted first (unless it already is the
  // target, whose vault entry step 3 may just have refreshed).
  const now = await ownedLogin(deps, targetId, first);
  if ("error" in now) return { ok: false, error: now.error };
  if (now.login.id !== targetId && namedRight(now)) await vaultLogin(deps, now.login);
  oauth = newerLogin(heldLogin(now, targetId), oauth)!; // Claude Code may have renewed the target's login meanwhile
  await deps.writeKeychain(buildKeychainPayload(now.login.kcRaw, oauth));
  await deps.writeClaudeJson(JSON.stringify({ ...now.login.claudeJson, oauthAccount: tIdent }, null, 2));
  return { ok: true, email: typeof tIdent.emailAddress === "string" ? tIdent.emailAddress : targetEmail, refreshed };
}
