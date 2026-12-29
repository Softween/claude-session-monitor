/**
 * The login Claude Code uses on this computer: its token in the keychain and its identity in ~/.claude.json.
 * Read only (features/accountSwitch.ts writes both). One reader per activation, so every feature shares its caches.
 */
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import { SECURITY } from "../remote";
import type { OAuthBlob } from "../rotation";
import { claudePlanTier } from "../view";

export interface ClaudeCredentials {
  token: string;
  expiresAt?: number; // epoch ms the access token expires (from the keychain payload)
  tier?: string; // claudePlanTier(): subscriptionType for Team/Enterprise, else rateLimitTier — used only for the plan label
  oauth?: OAuthBlob; // the whole claudeAiOauth object (vaulted for account rotation)
}

export interface ActiveIdentity {
  id: string;
  email: string;
  block?: Record<string, unknown>; // the whole oauthAccount object (vaulted for account rotation)
}

export interface ClaudeLogin {
  credentials(): Promise<ClaudeCredentials | undefined>; // a fresh keychain read
  credentialsCached(): Promise<ClaudeCredentials | undefined>;
  keepCredentials(creds: ClaudeCredentials, nowSec: number): void; // a fresh read made elsewhere
  forgetCredentials(): void; // the next cached read goes to the keychain
  failure(): string; // why the last keychain read failed (exit code of `security`, or "timeout"), for the log
  closed(): boolean; // the last keychain read was refused to this window (errSecInteractionNotAllowed, as over Remote-SSH)
  identity(): Promise<ActiveIdentity | undefined>; // parses ~/.claude.json (uncached: callers decide how often)
  identityAt(mtimeMs: number): Promise<ActiveIdentity | undefined>; // memoized on the file's mtime
  identityOf(token: string): Promise<ActiveIdentity | undefined>; // memoized on the token
  forgetIdentity(): void; // of the token
  identityMtimeMs(): Promise<number | undefined>; // of ~/.claude.json, undefined when missing: the cheap per-tick login-change probe
}

// The keychain read spawns a `security` subprocess; with a 10s usage poll that
// would be constant churn, so the credentials are cached and invalidated on 401/403
// (the login capture also replaces them with each of its fresh reads).
const TOKEN_TTL_SEC = 300;
const CLAUDE_JSON = `${os.homedir()}/.claude.json`;

/** The claudeAiOauth login in a credentials payload (the keychain item and ~/.claude/.credentials.json hold the same JSON). */
function parseClaudeCredentials(raw: string): ClaudeCredentials | undefined {
  try {
    const oauth = JSON.parse(raw.trim())?.claudeAiOauth;
    const token = oauth?.accessToken;
    if (!token || typeof token !== "string") return undefined;
    const tier = claudePlanTier(oauth.rateLimitTier, oauth.subscriptionType);
    return { token, expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined, tier, oauth };
  } catch {
    return undefined;
  }
}

/** Parse oauthAccount out of ~/.claude.json. */
async function readIdentityFile(): Promise<ActiveIdentity | undefined> {
  try {
    const raw = await fs.promises.readFile(CLAUDE_JSON, "utf8");
    const oa = JSON.parse(raw)?.oauthAccount;
    if (oa && typeof oa.accountUuid === "string" && oa.accountUuid && typeof oa.emailAddress === "string") {
      return { id: oa.accountUuid, email: oa.emailAddress, block: oa };
    }
  } catch {
    /* missing or unparsable — identity stays unknown */
  }
  return undefined;
}

export function claudeLogin(): ClaudeLogin {
  let cached: { creds: ClaudeCredentials; ts: number } | undefined;
  let keychainFailure = "";
  // Claude Code writes the active login to ~/.claude.json (oauthAccount) together with the keychain
  // token, so parsing that once per distinct token is enough — the file can be multi-MB, so never parse per poll.
  let byToken: { token: string; identity: ActiveIdentity | undefined } | undefined;
  let byMtime: { mtimeMs: number; identity: ActiveIdentity | undefined } | undefined;

  /** The capture loop and the active-login probe share one parse per change. */
  async function identityAt(mtimeMs: number): Promise<ActiveIdentity | undefined> {
    if (byMtime?.mtimeMs === mtimeMs) return byMtime.identity;
    const identity = await readIdentityFile();
    byMtime = { mtimeMs, identity };
    return identity;
  }

  /**
   * The login file Claude Code uses where the keychain is closed to it, as over Remote-SSH. Only a login that names the
   * active account counts: on a desktop Mac the file may hold an older login of another one.
   */
  async function readCredentialsFile(): Promise<ClaudeCredentials | undefined> {
    try {
      const creds = parseClaudeCredentials(await fs.promises.readFile(`${os.homedir()}/.claude/.credentials.json`, "utf8"));
      const active = creds && (await identityAt((await fs.promises.stat(CLAUDE_JSON)).mtimeMs));
      return active && (creds.oauth as { accountUuid?: unknown } | undefined)?.accountUuid === active.id ? creds : undefined;
    } catch {
      return undefined;
    }
  }

  function credentials(): Promise<ClaudeCredentials | undefined> {
    if (process.platform !== "darwin") return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const user = process.env.USER || os.userInfo().username || "";
      execFile(
        SECURITY,
        ["find-generic-password", "-a", user, "-w", "-s", "Claude Code-credentials"],
        { encoding: "utf8", timeout: 5000 },
        (err, stdout) => {
          const creds = err ? undefined : parseClaudeCredentials(String(stdout));
          keychainFailure = creds ? "" : !err ? "no login in the item" : err.killed ? "timeout" : `security exit ${String(err.code)}`;
          resolve(creds ?? readCredentialsFile());
        },
      );
    });
  }

  return {
    credentials,
    credentialsCached: async () => {
      if (cached && Date.now() / 1000 - cached.ts < TOKEN_TTL_SEC) return cached.creds;
      const c = await credentials();
      if (c) cached = { creds: c, ts: Date.now() / 1000 };
      return c;
    },
    keepCredentials: (creds, nowSec) => void (cached = { creds, ts: nowSec }),
    forgetCredentials: () => void (cached = undefined),
    failure: () => keychainFailure,
    closed: () => keychainFailure === "security exit 36",
    identity: readIdentityFile,
    identityAt,
    identityOf: async (token) => {
      if (byToken?.token === token) return byToken.identity;
      const identity = await readIdentityFile();
      byToken = { token, identity };
      return identity;
    },
    forgetIdentity: () => void (byToken = undefined),
    identityMtimeMs: async () => {
      try {
        return (await fs.promises.stat(CLAUDE_JSON)).mtimeMs;
      } catch {
        return undefined;
      }
    },
  };
}
