// Logins stay on their own computer (2026-12-23). VS Code keeps SecretStorage in its
// client, so a Remote-SSH window, whose extension host runs on the remote Mac, read and
// wrote the login entries of the Mac it was opened from. Each side seeded the other's
// logins into its own claude-switch vault, and since refresh tokens rotate, the first
// refresh of a shared login signed the other Mac out of that account.
// A remote window therefore keeps its logins under keys that name the computer it runs
// on. A local window keeps the plain keys, so nobody has to log in again; what a remote
// window of an older build left under those is told apart by its missing mark.
// Pure: extension.ts hands in ctx.secrets. Tokens are never logged.

import { tokenFingerprint } from "./capture";
import { parseJsonObject, vaultOauthKey, type OAuthBlob } from "./rotation";

/** The part of vscode.SecretStorage the logins need. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/** The mark of a stored login: the fingerprint of its refresh token, written with every login this computer stores. */
export const vaultOriginKey = (id: string): string => `csm.origin.${id}`;

/**
 * What a window's login keys end in: nothing in a local window, the extension host's
 * computer in a remote one: its pinned name (machineHost.ts), because a router may call two Macs
 * the same ("Mac.home"), else the full host name. macOS changes that with the network, which
 * only starts an empty store, while a shortened one could be shared by two computers.
 */
export function loginKeySuffix(remoteName: string | undefined, hostname: string): string {
  return remoteName ? `@${hostname.toLowerCase()}` : "";
}

/** `secrets` under this window's keys; storing or deleting a login does the same to its mark. */
export function loginStore(secrets: SecretStore, suffix: string): SecretStore {
  const oauthPrefix = vaultOauthKey("");
  const markKey = (key: string): string | undefined => (key.startsWith(oauthPrefix) ? vaultOriginKey(key.slice(oauthPrefix.length)) + suffix : undefined);
  return {
    get: (key) => secrets.get(key + suffix),
    store: async (key, value) => {
      await secrets.store(key + suffix, value);
      const mark = markKey(key);
      if (mark) await secrets.store(mark, tokenFingerprint((parseJsonObject(value) as OAuthBlob | undefined)?.refreshToken) ?? "");
    },
    delete: async (key) => {
      await secrets.delete(key + suffix);
      const mark = markKey(key);
      if (mark) await secrets.delete(mark);
    },
  };
}

/**
 * True when a stored login is known to be this computer's: its mark names it, or the
 * claude-switch vault here holds the same one. One without a refresh token has nothing
 * that rotates.
 */
export function isOwnLogin(own: OAuthBlob, mark: string | undefined, cli: OAuthBlob | null | undefined): boolean {
  const fp = tokenFingerprint(own.refreshToken);
  return !fp || fp === mark || fp === tokenFingerprint(cli?.refreshToken);
}
