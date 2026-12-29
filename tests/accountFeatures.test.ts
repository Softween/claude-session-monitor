import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
  keychain: "" as string, // the Claude Code login item; "" = none
  onKeychainRead: undefined as (() => void) | undefined,
  keychainHangs: false,
  keychainClosed: false, // `security` exits 36, as in a Remote-SSH window
  notes: [] as string[], // every message shown
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-account-features-test-home" };
});
vi.mock("child_process", async (orig) => ({
  ...(await orig<typeof import("child_process")>()),
  // the `security` tool over rec.keychain
  execFile: (_file: string, args: string[], _opts: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    if (args[0] === "add-generic-password") rec.keychain = Buffer.from(args[args.indexOf("-X") + 1], "hex").toString("utf8");
    else rec.onKeychainRead?.();
    if (rec.keychainClosed) return done(Object.assign(new Error("security failed"), { code: 36 }), "", "");
    done(rec.keychain && !rec.keychainHangs ? null : Object.assign(new Error("not found"), { killed: rec.keychainHangs }), rec.keychain, "");
  },
}));
vi.mock("vscode", () => {
  const show = async (text: string) => void rec.notes.push(text);
  return { window: { showErrorMessage: show, showInformationMessage: show, showWarningMessage: show, setStatusBarMessage: show } };
});

import { officialUsageFileFor, type AccountsFile } from "../src/core";
import { accountSwitcher } from "../src/features/accountSwitch";
import { activeAccountFeature } from "../src/features/activeAccount";
import { captureFeature } from "../src/features/capture";
import { loginVault, SWITCH_LOCK_FILE } from "../src/features/loginVault";
import { usageFeature } from "../src/features/usage";
import { featureStatuses } from "../src/health";
import { AccountState } from "../src/kernel/accountState";
import { claudeLogin } from "../src/kernel/claudeLogin";
import { FeatureRegistry, type Kernel } from "../src/kernel/features";
import { loginStore } from "../src/loginScope";
import { stageGuard } from "../src/safeStage";

const HOME = os.homedir(); // the mock's
const MONITOR = path.join(HOME, ".claude", "session-monitor");
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const EMAIL: Record<string, string> = { [A]: "a@x.com", [B]: "b@x.com" };
const HOUR = 3_600_000;

const identOf = (id: string) => ({ accountUuid: id, emailAddress: EMAIL[id], organizationUuid: `org-${id[0]}` });
const blob = (token: string, expiresAt = Date.now() + HOUR) => ({ accessToken: token, refreshToken: `r-${token}`, expiresAt });
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const registry = (): AccountsFile => readJson(path.join(MONITOR, "accounts.json"));
const writeRegistry = (activeId: string, ...ids: string[]) =>
  fs.writeFileSync(path.join(MONITOR, "accounts.json"), JSON.stringify({ v: 1, activeId, accounts: ids.map((id) => ({ id, email: EMAIL[id], lastSeenTs: 1 })) }));
/** Claude Code signed in on this computer. */
function signIn(id: string, token: string): void {
  rec.keychain = JSON.stringify({ claudeAiOauth: blob(token) });
  fs.writeFileSync(path.join(HOME, ".claude.json"), JSON.stringify({ oauthAccount: identOf(id) }));
}

/** claude-switch on this computer, with its copy of a login. */
function switchKeeps(id: string, token: string, expiresAt = Date.now() + HOUR, owner = id): void {
  const dir = path.join(HOME, ".claude", "state", "claude-switch", "vault");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(HOME, ".claude", "bin"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".claude", "bin", "claude-switch"), "");
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ claudeAiOauth: blob(token, expiresAt), oauthAccount: identOf(owner) }));
}

/** The account features wired as runtime.ts does it, over a made-up server and login store. */
function build() {
  const on = { claude: true, track: true, writes: true, polls: true, rotation: true, switching: false };
  const settings = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const asked: string[] = []; // every request: "usage <token>", "profile <token>", "refresh <refresh token>"
  const logs: string[] = [];
  const during = new Map<string, () => unknown>(); // request -> what happens while it is on its way, once
  const used = new Map<string, number>(); // token -> percent of both limits its usage answer says; without one: 401
  const owner = new Map<string, string>(); // token -> the account its profile names
  const renew = new Map<string, string | number>(); // refresh token -> the new access token, or the HTTP status that refuses it
  const answer = (status: number, body: unknown) => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
  const meanwhile = async (request: string) => {
    const act = during.get(request);
    during.delete(request);
    await act?.();
  };
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    if (url.endsWith("/oauth/token")) {
      const sent = JSON.parse(init.body!).refresh_token as string;
      asked.push(`refresh ${sent}`);
      await meanwhile(`refresh ${sent}`);
      const next = renew.get(sent) ?? 500;
      return typeof next === "string" ? answer(200, { access_token: next, refresh_token: `r-${next}`, expires_in: 3600 }) : answer(next, { error: next === 400 ? "invalid_grant" : "later" });
    }
    const token = init.headers.Authorization.slice("Bearer ".length);
    const kind = url.endsWith("/profile") ? "profile" : "usage";
    asked.push(`${kind} ${token}`);
    await meanwhile(`${kind} ${token}`);
    if (kind === "profile") return owner.has(token) ? answer(200, { account: { uuid: owner.get(token) } }) : answer(429, {});
    const pct = used.get(token);
    return pct === undefined ? answer(401, {}) : answer(200, { five_hour: { utilization: pct, resets_at: null }, seven_day: { utilization: pct, resets_at: null } });
  });
  const config = { claudeEnabled: () => on.claude, trackAllAccounts: () => on.track, planLabelFor: () => null };
  const kernel = {
    host: { configuration: () => ({ get: (key: string, fallback: unknown) => settings.get(key) ?? fallback }) },
    config,
    allowed: (id: string) => (id === "accountWrites" ? on.writes : id === "usagePolls" ? on.polls : on.rotation),
    log: (text: string) => void logs.push(text),
  } as unknown as Kernel;
  const logins = loginStore({ get: async (key) => secrets.get(key), store: async (key, value) => void secrets.set(key, value), delete: async (key) => void secrets.delete(key) }, "");
  const shared = { accounts: new AccountState(kernel.config), login: claudeLogin(), logins };
  const usageRequest = (token: string) => ({ url: "https://api.anthropic.com/api/oauth/usage", headers: { Authorization: `Bearer ${token}` } });
  const polled: number[] = []; // the active login's readings that reach the alerts
  const redraws = vi.fn(); // each finished poll asks for one
  const changed = () => void redraws();
  const vault = loginVault(kernel, { ...shared, seedHolds: new Map(), usageHeaders: (token) => usageRequest(token).headers });
  const switcher = accountSwitcher(kernel, { ...shared, vault, syncActive: () => active.syncActive(true), pollUsage: () => usage.pollUsage(true), use: () => null, mayWrite: () => on.writes, changed });
  const active = activeAccountFeature(kernel, { ...shared, changed });
  const capture = captureFeature(kernel, { ...shared, vault, switching: () => on.switching || switcher.switching() });
  const usage = usageFeature(kernel, { ...shared, vault, usageRequest, storeResets: () => {}, loginSeen: capture.seen, polled: (gauges) => (polled.push(gauges[0].pct), switcher.maybeAutoRotate()), changed });
  /** A login this window stored earlier; the registry knows when it expires. */
  const keep = async (id: string, token: string, expiresAt = Date.now() + HOUR) => {
    const { file } = shared.accounts;
    shared.accounts.save({ ...file, accounts: file.accounts.map((a) => (a.id === id ? { ...a, tokenExpiresAt: expiresAt } : a)) });
    await logins.store(`csm.oauth.${id}`, JSON.stringify(blob(token, expiresAt)));
    await logins.store(`csm.ident.${id}`, JSON.stringify(identOf(id)));
    await logins.store(`csm.token.${id}`, token);
  };
  const stored = (id: string) => JSON.parse(secrets.get(`csm.oauth.${id}`) ?? "null") as ReturnType<typeof blob> | null;
  const card = (id: string) => shared.accounts.current().accounts.find((a) => a.id === id)!;
  /** One tick of the extension: the three features in its order. */
  const tick = () => [active, capture, usage].forEach((feature) => void feature.refresh!({ now: Date.now() / 1000 }));
  const sent = (kind: string) => asked.filter((line) => line.startsWith(kind));
  return { on, settings, secrets, during, asked, sent, logs, used, owner, renew, ...shared, polled, redraws, vault, switcher, active, capture, usage, keep, stored, card, tick };
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => void Object.defineProperty(process, "platform", { ...platform, value: "darwin" })); // the keychain code runs on macOS only
afterAll(() => void Object.defineProperty(process, "platform", platform));
beforeEach(() => {
  fs.mkdirSync(MONITOR, { recursive: true });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  writeRegistry(A, A, B);
  signIn(A, "a1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rec.keychain = "";
  rec.onKeychainRead = undefined;
  rec.keychainHangs = false;
  rec.keychainClosed = false;
  rec.notes.length = 0;
  fs.rmSync(HOME, { recursive: true, force: true });
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("usage polls and stored logins", () => {
  it("renews a passive login about to expire, stores it, and polls with the new token", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    w.used.set("b2", 30);
    await w.usage.pollOtherAccounts(false);
    expect(w.asked).toEqual(["refresh r-b1", "usage b2"]);
    expect(w.stored(B)).toMatchObject({ accessToken: "b2", refreshToken: "r-b2" });
    expect(w.secrets.get(`csm.token.${B}`)).toBe("b2");
    expect(registry().accounts.find((a) => a.id === B)!.tokenExpiresAt).toBeGreaterThan(Date.now() + HOUR / 2);
    expect(registry()).toMatchObject({ activeId: A, accounts: [{ id: A }, { id: B }] });
    expect(w.card(B)).toMatchObject({ stale: false, gauges: [{ key: "session", pct: 30 }, { key: "weekly", pct: 30 }] });
    expect(await w.vault.refreshStoredAccount(A, blob("a1"), true)).toBeUndefined(); // Claude Code renews the active one
    expect(w.sent("refresh")).toHaveLength(1);
  });

  it("asks with the token it read for 5 minutes, or until the capture read a newer one", async () => {
    const w = build();
    const poll = async () => {
      later(31_000);
      await w.usage.pollUsage(false);
      return w.asked.at(-1);
    };
    w.used.set("a1", 10).set("a2", 10).set("a3", 10);
    await w.capture.capture(true); // the first pass sees a new account and drops the read token
    expect(await poll()).toBe("usage a1");
    rec.keychain = JSON.stringify({ claudeAiOauth: blob("a2") });
    expect(await poll()).toBe("usage a1");
    later(300_000);
    expect(await poll()).toBe("usage a2");
    rec.keychain = JSON.stringify({ claudeAiOauth: blob("a3") });
    await w.capture.capture(true);
    expect(await poll()).toBe("usage a3");
  });

  it("never sends a rejected refresh token again; another window's newer login ends that", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() - 1);
    w.renew.set("r-b1", 400);
    await w.usage.pollOtherAccounts(false);
    expect(w.card(B)).toMatchObject({ needsLogin: true, stale: true });
    await w.usage.pollOtherAccounts(true);
    expect(w.asked).toEqual(["refresh r-b1"]);
    await w.keep(B, "b2");
    w.used.set("b2", 10);
    await w.usage.pollOtherAccounts(true);
    expect(w.asked).toEqual(["refresh r-b1", "usage b2"]);
    expect(w.card(B)).toMatchObject({ needsLogin: false, stale: false });
  });

  it("waits 10 minutes after a failed renewal, unless the account signed in again meanwhile", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() - 1);
    await w.usage.pollOtherAccounts(false);
    await w.usage.pollOtherAccounts(false);
    expect(w.sent("refresh")).toHaveLength(1);
    later(10 * 60_000 + 1);
    await w.usage.pollOtherAccounts(false);
    expect(w.sent("refresh")).toHaveLength(2);
    w.vault.loginStored(B);
    await w.usage.pollOtherAccounts(false);
    expect(w.sent("refresh")).toHaveLength(3);
  });

  it("a poll follows the login: the keychain is read again once the active account moved", async () => {
    const w = build();
    w.used.set("a1", 10).set("b1", 20);
    await w.usage.pollUsage(false);
    signIn(B, "b1");
    expect(await w.active.syncActive()).toBe(true);
    later(31_000);
    await w.usage.pollUsage(false);
    expect(w.asked).toEqual(["usage a1", "usage b1"]);
    expect(registry().activeId).toBe(B);
    expect(w.accounts.activeUsage()!.gauges[0].pct).toBe(20);
  });

  it("a keychain closed to this window: the active login is polled with claude-switch's copy, which is never renewed or stored", async () => {
    const w = build();
    rec.keychainClosed = true;
    w.used.set("a1", 42).set("a2", 69);
    switchKeeps(B, "b1");
    await w.usage.pollUsage(true);
    expect(w.asked).toEqual([]); // no copy of the active login: nothing is asked, least of all with another account's
    switchKeeps(A, "a1", Date.now() - 1);
    await w.usage.pollUsage(true);
    expect(w.asked).toEqual([]); // expired: Claude Code renews it, not this window
    switchKeeps(A, "a2");
    await w.usage.pollUsage(true);
    await w.capture.capture(true);
    later(31_000);
    await w.usage.pollUsage(false);
    expect(w.asked).toEqual(["usage a2", "usage a2"]);
    expect(readJson(officialUsageFileFor(A))).toMatchObject({ gauges: [{ key: "session", pct: 69 }, { key: "weekly", pct: 69 }], ts: Date.now() / 1000 });
    expect(w.card(A)).toMatchObject({ active: true, gauges: [{ key: "session", pct: 69 }, { key: "weekly", pct: 69 }] });
    expect(registry().activeId).toBe(A);
    expect([...w.secrets.keys()]).toEqual([]);
  });

  it("claude-switch's copy is left alone while the keychain is open, and when it is another account's login", async () => {
    const w = build();
    w.used.set("a1", 42);
    switchKeeps(A, "a1");
    rec.keychain = ""; // signed out here
    await w.usage.pollUsage(true);
    expect(await w.vault.claimCredentials(A)).toEqual({ why: "no keychain token" });
    rec.keychainClosed = true;
    switchKeeps(A, "a1", undefined, B);
    await w.usage.pollUsage(true);
    expect(w.asked).toEqual([]);
  });

  it("claude-switch's copy: a refused one is not sent again until it is renewed or the user refreshes", async () => {
    const w = build();
    rec.keychainClosed = true;
    switchKeeps(A, "a1");
    const poll = async (force = false) => {
      later(31_000);
      await w.usage.pollUsage(force);
      return w.asked.length;
    };
    expect(await poll()).toBe(1);
    expect(await poll()).toBe(1);
    expect(await poll(true)).toBe(2);
    expect(await poll()).toBe(2);
    w.used.set("a2", 69);
    switchKeeps(A, "a2");
    expect(await poll()).toBe(3);
    expect(w.asked.at(-1)).toBe("usage a2");
    expect(w.accounts.fails.has(A)).toBe(false);
  });

  it("claude-switch's copy: a refusal is noted on the account that was asked for, and a broken token is not logged", async () => {
    const w = build();
    rec.keychainClosed = true;
    signIn(B, "b1"); // this window still takes A for the active one
    switchKeeps(B, "b1");
    await w.usage.pollUsage(true);
    expect([...w.accounts.fails.keys()]).toEqual([B]);
    vi.stubGlobal("fetch", async (_url: string, init: { headers: Record<string, string> }) => Promise.reject(new TypeError(`Headers.append: "${init.headers.Authorization}" is an invalid header value.`)));
    switchKeeps(B, "se\ncret");
    await w.usage.pollUsage(true);
    expect(w.logs.join()).toContain("usage: fetch error TypeError: Headers.append");
    expect(w.logs.join()).not.toContain("cret");
  });

  it("claude-switch's copy: a login that changes during the request gets no reading of the previous one", async () => {
    const w = build();
    rec.keychainClosed = true;
    w.used.set("a1", 90).set("b1", 20);
    switchKeeps(A, "a1");
    switchKeeps(B, "b1");
    w.during.set("usage a1", () => signIn(B, "b1")); // ~/.claude.json names B; this window has not noticed yet
    await w.usage.pollUsage(true);
    expect(fs.existsSync(officialUsageFileFor(B))).toBe(false);
    expect(readJson(officialUsageFileFor(A)).gauges[0].pct).toBe(90);
  });

  it("a poll that raced a switch keeps its reading but does not undo the switch", async () => {
    const w = build();
    w.used.set("a1", 10);
    await w.usage.pollUsage(false);
    writeRegistry(A, A, B);
    rec.onKeychainRead = () => {
      rec.onKeychainRead = undefined;
      w.accounts.activeNow = { id: B, email: EMAIL[B], atMs: Date.now(), source: "claude.json" };
    };
    await w.usage.pollUsage(true);
    expect(registry().activeId).toBe(B);
    expect(w.accounts.usage.get(A)!.usage!.gauges[0].pct).toBe(10);
  });

  it("a renewal keeps what another window wrote to the registry meanwhile", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    w.during.set("refresh r-b1", () => writeRegistry(B, A, B)); // it switched to B
    await w.vault.refreshStoredAccount(B, w.stored(B)!, false);
    expect(registry().activeId).toBe(B);
    expect(registry().accounts.find((a) => a.id === B)!.tokenExpiresAt).toBeGreaterThan(Date.now() + HOUR / 2);
  });

  it("a switch during a poll: the late answer is not shown as the new login's, which is polled after it", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1");
    w.used.set("a1", 90).set("b1", 20);
    w.during.set("usage a1", () => w.switcher.switchToAccount(B));
    await w.usage.pollUsage(false);
    await vi.waitFor(() => expect(w.sent("usage")).toEqual(["usage a1", "usage b1"]));
    await vi.waitFor(() => expect(w.accounts.liveAcct).toBe(B));
    expect(w.accounts.usage.has(A)).toBe(false);
    expect(w.polled).toEqual([20]); // 90% of the old login alerts nobody
    expect(fs.readFileSync(path.join(MONITOR, "limits-history.jsonl"), "utf8")).not.toContain('"fh":90');
    expect(w.accounts.usage.get(B)!.usage!.gauges[0].pct).toBe(20);
    expect(registry().activeId).toBe(B);
  });

  it("polls once more, not without end, when the active account keeps moving", async () => {
    const w = build();
    w.used.set("a1", 90);
    const flip = () => {
      w.accounts.adopt({ ...w.accounts.file, activeId: w.accounts.file.activeId === A ? B : A });
      w.during.set("usage a1", flip);
    };
    w.during.set("usage a1", flip);
    await w.usage.pollUsage(false);
    expect(w.asked).toEqual(["usage a1", "usage a1"]);
  });

  it("a renewal of an account another window forgot meanwhile brings nothing of it back", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    w.during.set("refresh r-b1", async () => {
      writeRegistry(A, A);
      for (const kind of ["token", "oauth", "ident"]) await w.logins.delete(`csm.${kind}.${B}`);
    });
    await w.vault.refreshStoredAccount(B, w.stored(B)!, false);
    expect([...w.secrets.keys()].filter((key) => key.includes(B))).toEqual([]);
    expect(registry().accounts.map((a) => a.id)).toEqual([A]);
  });

  it("a renewal with an unreadable registry keeps the accounts this window knows", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    w.during.set("refresh r-b1", () => fs.rmSync(path.join(MONITOR, "accounts.json")));
    await w.vault.refreshStoredAccount(B, w.stored(B)!, false);
    expect(w.stored(B)).toMatchObject({ accessToken: "b2" });
    expect(registry().accounts.map((a) => a.id)).toEqual([A, B]);
  });

  it("a switch waits for a renewal of the same login and uses the new one; a renewal during a switch is left out", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    w.used.set("b2", 20);
    let running: Promise<unknown> | undefined;
    w.during.set("refresh r-b1", () => void (running = w.switcher.switchToAccount(B)));
    await w.vault.refreshStoredAccount(B, w.stored(B)!, false);
    expect(JSON.parse(rec.keychain).claudeAiOauth.accessToken).toBe("a1");
    w.during.set("profile a1", async () => expect(await w.vault.refreshStoredAccount(B, w.stored(B)!, true)).toBeUndefined());
    await running;
    expect(w.sent("refresh")).toEqual(["refresh r-b1"]);
    expect(JSON.parse(rec.keychain).claudeAiOauth.accessToken).toBe("b2");
  });

  it("a login that another window renewed, or that Claude Code uses by now, is not renewed", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 3 * 60_000);
    const read = w.stored(B)!;
    w.renew.set("r-b1", "b2");
    signIn(B, "b9"); // a finished switch this window has not followed yet
    expect(await w.vault.refreshStoredAccount(B, read, true)).toBeUndefined();
    signIn(A, "b1"); // one that only wrote the keychain
    expect(await w.vault.refreshStoredAccount(B, read, true)).toBeUndefined();
    rec.keychainHangs = true; // nobody can say which login Claude Code uses
    expect(await w.vault.refreshStoredAccount(B, read, true)).toBeUndefined();
    rec.keychainHangs = false;
    signIn(A, "a1");
    await w.keep(B, "b3");
    expect(await w.vault.refreshStoredAccount(B, read, true)).toBeUndefined();
    expect(w.sent("refresh")).toEqual([]);
    await w.keep(B, "b1");
    expect(await w.vault.refreshStoredAccount(B, read, true)).toBe("b2");
  });

  it("a token polled before ~/.claude.json named its account is not held to the old account", async () => {
    const w = build();
    w.used.set("a1", 90).set("b1", 20);
    rec.keychain = JSON.stringify({ claudeAiOauth: blob("b1") }); // an outside switch writes the keychain first
    await w.usage.pollUsage(true);
    await w.active.syncActive();
    signIn(B, "b1");
    w.accounts.adopt({ ...w.accounts.file, activeId: B }); // the registry read got there first
    await w.active.syncActive();
    await w.usage.pollUsage(true);
    expect(w.accounts.liveAcct).toBe(B);
    expect(registry().activeId).toBe(B);
  });

  it("with Claude off a tick reads nothing and asks nothing; on, the active login goes every 5 s and the others every 30", async () => {
    const w = build();
    await w.keep(B, "b1");
    w.used.set("a1", 10).set("b1", 20);
    w.settings.set("usagePollSeconds", 5);
    w.on.claude = false;
    signIn(B, "b1");
    const read = vi.fn();
    rec.onKeychainRead = read;
    w.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.asked).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(w.accounts.file.activeId).toBe(A);
    signIn(A, "a1");
    w.on.claude = true;
    w.tick();
    await vi.waitFor(() => expect(w.redraws).toHaveBeenCalledTimes(2));
    expect(w.sent("usage").sort()).toEqual(["usage a1", "usage b1"]);
    later(5_000);
    w.tick();
    later(1_000);
    writeRegistry(A, A); // another window forgot B
    w.used.delete("a1"); // a good poll would read the registry at once
    w.tick();
    await vi.waitFor(() => expect(w.sent("usage a1")).toHaveLength(2));
    expect(w.accounts.file.accounts.map((a) => a.id)).toEqual([A, B]);
    expect(w.sent("usage b1")).toHaveLength(1);
    later(25_000);
    w.tick();
    expect(w.accounts.file.accounts.map((a) => a.id)).toEqual([A]);
    await w.active.syncActive(true); // the ticks' own reads that are still running are dropped, not left to the next test
  });

  it("without account writes the login it follows stays in memory, through the 30 s registry read too", async () => {
    const w = build();
    w.on.writes = w.on.polls = false;
    signIn(B, "b1");
    w.tick();
    await vi.waitFor(() => expect(w.accounts.file.activeId).toBe(B));
    later(31_000);
    w.tick();
    expect(w.accounts.file.activeId).toBe(B);
    expect(registry().activeId).toBe(A);
    expect(w.asked).toEqual([]);
  });
});

it("a step that throws shows as an error of the limits in the health file, and the other steps still run", () => {
  const w = build();
  const ran: string[] = [];
  for (const broken of [w.active, w.capture, w.usage]) {
    const stages = stageGuard(() => {}, () => 1000);
    const polls = new FeatureRegistry<{ now: number }>(stages);
    for (const { name } of [w.active, w.capture, w.usage]) {
      polls.register({
        name,
        refresh: () => {
          if (name === broken.name) throw new Error("broken");
          ran.push(name);
        },
      });
    }
    polls.refresh({ now: 1 });
    expect(featureStatuses({ limits: true }, stages.lastFailures(), 1000).limits).toBe("error");
  }
  expect(ran).toHaveLength(6);
});

describe("login capture", () => {
  it("stores a new login once it held 3 s and its profile named it", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.capture.capture(false);
    expect(w.stored(A)).toBeNull();
    later(3_000);
    await w.capture.capture(false);
    expect(w.stored(A)).toMatchObject({ accessToken: "a1" });
    expect(w.secrets.get(`csm.token.${A}`)).toBe("a1");
    later(1_000);
    await w.capture.capture(true);
    expect(w.sent("profile")).toHaveLength(1);
  });

  it("a poll that read a login not stored yet makes the next tick capture it", async () => {
    const w = build();
    w.owner.set("a1", A);
    w.used.set("a1", 10);
    await w.capture.capture(false); // the regular read: the next one is 60 s away
    later(3_000);
    await w.capture.capture(false);
    rec.keychain = JSON.stringify({ claudeAiOauth: blob("a2") }); // Claude Code renewed the token; ~/.claude.json did not change
    w.owner.set("a2", A);
    w.used.set("a2", 10);
    await w.usage.pollUsage(true);
    await w.capture.capture(false);
    later(3_000);
    await w.capture.capture(false);
    expect(w.stored(A)).toMatchObject({ accessToken: "a2" });
  });

  it("a switch while the profile is asked wins: the late capture does not bring the old login back", async () => {
    const w = build();
    await w.keep(B, "b1");
    w.used.set("b1", 20);
    w.owner.set("a1", A);
    await w.capture.capture(false);
    later(3_000);
    w.during.set("profile a1", () => w.switcher.switchToAccount(B));
    await w.capture.capture(false);
    expect(w.accounts.file.activeId).toBe(B);
    expect(registry().activeId).toBe(B);
  });

  it("a login replaced by another /login while its profile is asked is still kept, and does not become active again", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.capture.capture(false);
    later(3_000);
    w.during.set("profile a1", async () => {
      signIn(B, "b1");
      await w.active.syncActive();
    });
    await w.capture.capture(false);
    expect(w.stored(A)).toMatchObject({ accessToken: "a1" });
    expect(registry().activeId).toBe(B);
  });

  it.each(["then replaced", "still named"])("a login of an account with a newer one stored while its profile is asked, %s, is not stored over it", async (now) => {
    const w = build();
    w.owner.set("a1", A);
    await w.capture.capture(false);
    later(3_000);
    w.during.set("profile a1", async () => {
      await w.keep(A, "a2", Date.now() + 7_200_000); // what a finished switch leaves: the CLI had renewed the token
      if (now === "then replaced") signIn(B, "b1");
    });
    await w.capture.capture(false);
    expect(w.stored(A)).toMatchObject({ accessToken: "a2" });
  });

  it("a capture stores nothing while another window switches, and then not over the newer login that one stored", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.capture.capture(false);
    later(3_000);
    let early: unknown;
    w.during.set("profile a1", () => {
      fs.writeFileSync(SWITCH_LOCK_FILE, `${process.pid} ${Date.now()} other`);
      setTimeout(async () => {
        early = w.stored(A);
        await w.keep(A, "a2", Date.now() + 7_200_000);
        fs.rmSync(SWITCH_LOCK_FILE);
      }, 50);
    });
    await w.capture.capture(false);
    expect(early).toBeNull();
    expect(w.stored(A)).toMatchObject({ accessToken: "a2" });
  });

  it("a capture stores nothing over what a switch that began meanwhile keeps", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.capture.capture(false);
    later(3_000);
    w.during.set("profile a1", () => (w.on.switching = true));
    await w.capture.capture(false);
    expect(w.stored(A)).toBeNull();
  });

  it("does not read a login while an account switch writes it", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1");
    let during: Promise<void> | undefined;
    let reads = 0;
    rec.onKeychainRead = () => {
      reads++;
      during ??= w.capture.capture(true);
    };
    w.used.set("b1", 20);
    await w.switcher.switchToAccount(B);
    await during;
    expect(reads).toBe(4); // the switch reads it three times (once more after its owner was asked), the usage poll after it once
  });
});

describe("account switches", () => {
  it("writes the target's login for Claude Code, keeps the old one, and polls with the new token", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1");
    w.used.set("a1", 10).set("b1", 20);
    await w.usage.pollUsage(false);
    await w.switcher.switchToAccount(B);
    expect(JSON.parse(rec.keychain).claudeAiOauth.accessToken).toBe("b1");
    expect(readJson(path.join(HOME, ".claude.json")).oauthAccount.accountUuid).toBe(B);
    expect(w.stored(A)).toMatchObject({ accessToken: "a1" });
    expect(registry().activeId).toBe(B);
    expect(w.asked).toEqual(["usage a1", "profile a1", "usage b1"]);
    expect(w.accounts.liveAcct).toBe(B);
    expect(w.switcher.switching()).toBe(false);
  });

  it("a login in the keychain that belongs to another account is neither filed under the active one nor overwritten", async () => {
    const w = build();
    await w.keep(A, "a1");
    await w.keep(B, "b1");
    rec.keychain = JSON.stringify({ claudeAiOauth: blob("c1") });
    w.owner.set("c1", "cccccccc-3333-4333-8333-333333333333");
    await w.switcher.switchToAccount(B);
    expect(w.stored(A)).toMatchObject({ accessToken: "a1" });
    expect(JSON.parse(rec.keychain).claudeAiOauth.accessToken).toBe("c1");
    expect(registry().activeId).toBe(A);
    expect(rec.notes).toEqual([expect.stringContaining("another account")]);
  });

  it("a second switch and a remote one wait for the running one; refused writes change nothing", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1");
    w.used.set("b1", 20);
    const running = w.switcher.switchToAccount(B);
    expect(w.switcher.switching()).toBe(true);
    expect(await w.switcher.remoteSwitch(EMAIL[B])).toEqual({ ok: false, message: "an account switch is already running" });
    await w.switcher.switchToAccount(B);
    await running;
    expect(rec.notes).toEqual([expect.stringContaining("Switched Claude Code to b@x.com")]);
    w.on.writes = false;
    await w.switcher.switchToAccount(A);
    await w.switcher.forgetOtherAccounts();
    expect(registry()).toMatchObject({ activeId: B, accounts: [{}, {}] });
  });

  it("a remote switch without claude-switch does it here and says so, in a window that followed the old login until then", async () => {
    const w = build();
    w.owner.set("a1", A);
    await w.keep(B, "b1");
    w.used.set("b1", 20);
    await w.active.syncActive();
    expect(await w.switcher.remoteSwitch(EMAIL[B])).toMatchObject({ ok: true });
    expect(registry().activeId).toBe(B);
  });

  it("rotates after a poll that shows the active account nearly used up, once, and only when it is asked to", async () => {
    const w = build();
    await w.keep(A, "a1");
    await w.keep(B, "b1");
    w.used.set("a1", 95).set("b1", 20);
    await w.usage.pollOtherAccounts(false);
    await w.usage.pollUsage(true);
    expect(w.switcher.switching()).toBe(false); // the setting is off
    w.settings.set("autoRotate", true);
    w.on.rotation = false; // observer mode
    await w.usage.pollUsage(true);
    expect(w.switcher.switching()).toBe(false);
    w.on.rotation = true;
    await w.usage.pollUsage(true);
    await vi.waitFor(() => expect(registry().activeId).toBe(B));
    await vi.waitFor(() => expect(w.switcher.switching()).toBe(false));
    expect(rec.notes.at(-1)).toMatch(/^Auto-rotate: switched Claude Code to b@x\.com/);
    w.used.set("a1", 5).set("b1", 95);
    later(9 * 60_000);
    await w.usage.pollOtherAccounts(true);
    await w.usage.pollUsage(true);
    expect(w.switcher.switching()).toBe(false); // not within 10 minutes
    later(60_000);
    w.switcher.maybeAutoRotate();
    expect(w.switcher.switching()).toBe(true);
    await vi.waitFor(() => expect(w.switcher.switching()).toBe(false));
  });

  it("an automatic switch that is refused is not tried again for 10 minutes", async () => {
    const w = build();
    await w.keep(B, "b1");
    w.used.set("a1", 95).set("b1", 20);
    await w.usage.pollOtherAccounts(false);
    w.owner.set("a1", "cccccccc-3333-4333-8333-333333333333");
    w.settings.set("autoRotate", true);
    for (let i = 0; i < 3; i++) {
      await w.usage.pollUsage(true);
      await vi.waitFor(() => expect(w.switcher.switching()).toBe(false));
    }
    expect(rec.notes).toHaveLength(1);
  });

  it("an automatic switch that finds the lock held says nothing and tries again at the next poll", async () => {
    const w = build();
    await w.keep(A, "a1");
    await w.keep(B, "b1");
    w.used.set("a1", 95).set("b1", 20);
    await w.usage.pollOtherAccounts(false);
    w.settings.set("autoRotate", true);
    fs.writeFileSync(SWITCH_LOCK_FILE, `${process.pid} ${Date.now()} other`);
    await w.usage.pollUsage(true);
    await vi.waitFor(() => expect(w.switcher.switching()).toBe(false));
    expect(rec.notes).toEqual([]);
    fs.rmSync(SWITCH_LOCK_FILE);
    await w.usage.pollUsage(true);
    await vi.waitFor(() => expect(registry().activeId).toBe(B));
    await vi.waitFor(() => expect(w.switcher.switching()).toBe(false));
  });

  it("does not rotate when another window already switched", async () => {
    const w = build();
    await w.keep(B, "b1");
    w.used.set("a1", 95).set("b1", 20);
    await w.usage.pollOtherAccounts(false);
    await w.usage.pollUsage(true);
    w.settings.set("autoRotate", true);
    writeRegistry(B, A, B);
    w.switcher.maybeAutoRotate();
    expect(w.switcher.switching()).toBe(false);
    expect(rec.notes).toEqual([]);
  });

  it("forgets the other accounts with their tokens and readings", async () => {
    const w = build();
    await w.keep(A, "a1");
    await w.keep(B, "b1");
    w.used.set("b1", 20);
    await w.usage.pollOtherAccounts(false);
    expect(fs.existsSync(officialUsageFileFor(B))).toBe(true);
    await w.switcher.forgetOtherAccounts();
    expect([...w.secrets.keys()].filter((key) => key.includes(B))).toEqual([]);
    expect(w.stored(A)).toMatchObject({ accessToken: "a1" });
    expect(fs.existsSync(officialUsageFileFor(B))).toBe(false);
    expect(w.accounts.usage.has(B)).toBe(false);
    expect(registry().accounts.map((a) => a.id)).toEqual([A]);
  });

  it("forgetting waits for a renewal under way, which leaves nothing of the account behind", async () => {
    const w = build();
    await w.keep(B, "b1", Date.now() + 60_000);
    w.renew.set("r-b1", "b2");
    let forgetting: Promise<void> | undefined;
    w.during.set("refresh r-b1", () => void (forgetting = w.switcher.forgetOtherAccounts()));
    expect(await w.vault.refreshStoredAccount(B, w.stored(B)!, false)).toBe("b2");
    await forgetting;
    expect([...w.secrets.keys()].filter((key) => key.includes(B))).toEqual([]);
    expect(registry().accounts.map((a) => a.id)).toEqual([A]);
  });

  it("reports the one known account to the remote bridge with its usage and no best pick", async () => {
    writeRegistry(A, A);
    const w = build();
    w.used.set("a1", 40);
    await w.usage.pollUsage(false);
    expect(w.switcher.remoteAccounts()).toMatchObject({ bestId: null, accounts: [{ id: A, active: true, gauges: [{ key: "session", pct: 40 }, { key: "weekly", pct: 40 }] }] });
  });
});

describe("credentials for a reset claim", () => {
  it("come fresh from the keychain for the active login, and not at all once it changed during the read", async () => {
    const w = build();
    expect(await w.vault.claimCredentials(A)).toEqual({ token: "a1", orgUuid: "org-a", why: "" });
    rec.onKeychainRead = () => {
      rec.onKeychainRead = undefined;
      signIn(B, "b1");
      fs.utimesSync(path.join(HOME, ".claude.json"), 1, 1);
    };
    expect(await w.vault.claimCredentials(A)).toEqual({ why: "the active login changed meanwhile" });
  });

  it("come from claude-switch's copy for the active login when the keychain is closed to this window", async () => {
    const w = build();
    rec.keychainClosed = true;
    expect(await w.vault.claimCredentials(A)).toEqual({ why: "no stored token" });
    switchKeeps(A, "a1");
    expect(await w.vault.claimCredentials(A)).toEqual({ token: "a1", orgUuid: "org-a", why: "" });
    switchKeeps(A, "a1", Date.now());
    expect((await w.vault.claimCredentials(A)).token).toBeUndefined();
    expect(w.asked).toEqual([]);
  });

  it("come from the stored login for another account, never renewed for it", async () => {
    const w = build();
    expect(await w.vault.claimCredentials(B)).toEqual({ why: "no stored token" });
    await w.keep(B, "b1");
    expect(await w.vault.claimCredentials(B)).toEqual({ token: "b1", orgUuid: "org-b", why: "" });
    await w.keep(B, "b1", Date.now());
    expect((await w.vault.claimCredentials(B)).token).toBeUndefined();
    expect(w.asked).toEqual([]);
  });
});
