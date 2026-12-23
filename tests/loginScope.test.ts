import { describe, expect, it } from "vitest";
import { tokenFingerprint } from "../src/capture";
import { isOwnLogin, loginKeySuffix, loginStore, vaultOriginKey } from "../src/loginScope";
import { vaultIdentKey, vaultOauthKey } from "../src/rotation";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const login = (tag: string) => ({ accessToken: `at-${tag}`, refreshToken: `rt-${tag}`, expiresAt: 1 });

/** SecretStorage of one VS Code client, over a Map. */
function client() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k: string) => data.get(k),
    store: async (k: string, v: string) => void data.set(k, v),
    delete: async (k: string) => void data.delete(k),
  };
}

describe("loginKeySuffix", () => {
  it("a local window keeps the plain keys", () => {
    expect(loginKeySuffix(undefined, "main.home")).toBe("");
    expect(loginKeySuffix("", "main.home")).toBe("");
  });
  it("a remote window's keys name the computer its extension host runs on, whatever the kind of remote", () => {
    expect(loginKeySuffix("ssh-remote", "Second-Mac.home")).toBe("@second-mac.home");
    expect(loginKeySuffix("tunnel", "Second-Mac.home")).toBe("@second-mac.home");
    expect(loginKeySuffix("ssh-remote", "third.home")).not.toBe(loginKeySuffix("ssh-remote", "third.office"));
  });
});

describe("loginStore", () => {
  it("windows of two computers on one client never read, overwrite or delete each other's logins", async () => {
    const secrets = client();
    const main = loginStore(secrets, loginKeySuffix(undefined, "main"));
    const second = loginStore(secrets, loginKeySuffix("ssh-remote", "second"));
    const keys = [vaultOauthKey(A), vaultIdentKey(A), `csm.token.${A}`];
    for (const k of keys) await main.store(k, JSON.stringify(login("main")));
    for (const k of keys) expect(await second.get(k)).toBeUndefined();
    for (const k of keys) await second.store(k, JSON.stringify(login("second")));
    for (const k of keys) expect(await main.get(k)).toBe(JSON.stringify(login("main")));
    for (const k of keys) await second.delete(k);
    for (const k of keys) expect(await main.get(k)).toBe(JSON.stringify(login("main")));
    expect([...secrets.data.keys()].filter((k) => k.includes("@"))).toEqual([]); // the mark went with the login
  });

  it("a stored login leaves its fingerprint as the mark, never the token, and the mark goes with the login", async () => {
    const secrets = client();
    const store = loginStore(secrets, "");
    await store.store(vaultOauthKey(A), JSON.stringify(login("x")));
    expect(secrets.data.get(vaultOriginKey(A))).toBe(tokenFingerprint("rt-x"));
    await store.store(vaultIdentKey(A), "{}");
    await store.store(`csm.token.${A}`, "at-x");
    expect(secrets.data.size).toBe(4); // only the oauth entry is marked
    await store.delete(vaultOauthKey(A));
    expect(secrets.data.has(vaultOriginKey(A))).toBe(false);
  });
});

describe("isOwnLogin", () => {
  it("own when the mark names it or claude-switch's vault on this computer holds it", () => {
    expect(isOwnLogin(login("x"), tokenFingerprint("rt-x"), undefined)).toBe(true);
    expect(isOwnLogin(login("x"), undefined, login("x"))).toBe(true);
    expect(isOwnLogin(login("x"), tokenFingerprint("rt-old"), login("x"))).toBe(true);
  });
  it("not own without a mark, or when the mark names another login (an older build in another computer's window wrote over it)", () => {
    expect(isOwnLogin(login("x"), undefined, undefined)).toBe(false);
    expect(isOwnLogin(login("x"), "", { accessToken: "at" })).toBe(false);
    expect(isOwnLogin(login("x"), tokenFingerprint("rt-y"), login("y"))).toBe(false);
  });
  it("a login without a refresh token has nothing that rotates", () => expect(isOwnLogin({ accessToken: "at" }, undefined, undefined)).toBe(true));
});
