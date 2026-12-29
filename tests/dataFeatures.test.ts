import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
  codex: [] as Array<{ executable: string; home?: string; disposed: boolean; answer(snapshot: unknown): void; fail(error: Error): void }>, // the app-server clients, oldest first
  asks: [] as string[], // the warnings and modals shown
  answer: (async () => undefined) as (text: string) => Promise<string | undefined>, // what the user picks in them
  notes: [] as string[], // information and status bar messages
  commands: [] as string[],
  scripts: [] as string[], // what osascript would run
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-data-features-test-home" };
});
vi.mock("child_process", async (orig) => ({ ...(await orig<typeof import("child_process")>()), execFile: (_file: string, args: string[]) => void rec.scripts.push(args.at(-1)!) })); // no osascript
vi.mock("vscode", () => ({
  window: {
    showWarningMessage: (text: string) => (rec.asks.push(text), rec.answer(text)),
    showErrorMessage: (text: string) => (rec.asks.push(text), rec.answer(text)),
    showInformationMessage: async (text: string) => void rec.notes.push(text),
    setStatusBarMessage: (text: string) => void rec.notes.push(text),
  },
  commands: { executeCommand: async (id: string) => void rec.commands.push(id) },
}));
vi.mock("../src/providers/codex", async (orig) => ({
  ...(await orig<typeof import("../src/providers/codex")>()),
  CodexAppServerClient: class {
    disposed = false;
    answer!: (snapshot: unknown) => void;
    fail!: (error: Error) => void;
    constructor(readonly executable: string, _timeoutMs?: number, readonly home?: string) {
      rec.codex.push(this);
    }
    refresh = () => new Promise((resolve, reject) => ([this.answer, this.fail] = [resolve, reject]));
    refreshUsage = async () => ({ usage: null, health: { provider: "codex", state: "ready" } });
    dispose() {
      this.disposed = true;
    }
  },
}));

import type { AutomationGate } from "../src/automationGate";
import { BurnTracker } from "../src/burnTracker";
import type { AccountsFile } from "../src/core";
import { autoResumeFeature } from "../src/features/autoResume";
import { burnFeature } from "../src/features/burn";
import { codexFeature } from "../src/features/codex";
import { notificationsFeature } from "../src/features/notifications";
import { resetsFeature } from "../src/features/resets";
import { FEATURES, featureStatuses } from "../src/health";
import { FeatureRegistry, type Kernel, type SwitchableFeature } from "../src/kernel/features";
import type { Kept } from "../src/loadRuntime";
import type { SessionView } from "../src/providers/types";
import { resetsFileText, type CedarEmber } from "../src/resets";
import { stageGuard } from "../src/safeStage";

const HOME = os.homedir(); // the mock's
const MONITOR = path.join(HOME, ".claude", "session-monitor");
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";

/** The features by their health file key, over one kernel whose switches and settings a test sets. */
function build(
  stored = new Map<string, unknown>(), // globalState, which a reload and other windows share
  kept: Pick<Kept, "unansweredClaims" | "sweptReset"> = { unansweredClaims: {}, sweptReset: { fireAt: 0 } }, // what the next build of the runtime gets in this window
) {
  const on = { claude: true, codex: true, claims: true, autoResume: true, allowed: true, sweeping: false, held: false, elsewhere: false };
  const settings = new Map<string, unknown>();
  const rows: SessionView[] = [];
  const load = new Map<string, { cpu: number; rssMb: number }>(); // each session's processes
  const stages = stageGuard(() => {});
  const asked: string[] = []; // what the features asked runtime.ts to do
  const cuts: Array<() => void> = []; // what each sweep calls when its build ends in the middle of it
  const kernel = {
    ctx: { globalState: { get: (key: string, fallback: unknown) => stored.get(key) ?? fallback, update: async (key: string, value: unknown) => void stored.set(key, value) } },
    host: { workspaceCwd: () => "/w", configuration: () => ({ get: (key: string, fallback: unknown) => (settings.has(key) ? settings.get(key) : fallback) }) },
    config: { claudeEnabled: () => on.claude, codexEnabled: () => on.codex, autoResumeAll: () => on.autoResume, codexExtraHomes: () => settings.get("codexExtraHomes") },
    allowed: () => on.allowed,
    log: () => {},
  } as unknown as Kernel;
  const features = {
    burn: burnFeature(kernel, { rows: () => rows, show: (p) => void asked.push(`burn ${p.windowMs}`), open: (v) => void asked.push(`open ${v.key}`) }),
    resets: resetsFeature(kernel, {
      accounts: () => ({ version: 1, activeId: ACCOUNT, accounts: [{ id: ACCOUNT, email: "a@x.com" }] }) as unknown as AccountsFile,
      usageFail: () => undefined,
      credentials: async () => (asked.push("credentials"), { token: "token-a", orgUuid: ORG, why: "" }),
      mayClaim: () => on.claims,
      save: (file, text) => fs.writeFileSync(file, text),
      changed: () => void asked.push("resets changed"),
      unanswered: kept.unansweredClaims,
    }),
    notifications: notificationsFeature(kernel, { stages, resources: (v) => load.get(v.key), openTranscript: () => {} }),
    autoResume: autoResumeFeature(kernel, {
      rows: () => rows,
      sessionResetMs: () => Date.parse("2026-12-27T12:00:00Z"),
      gate: () => ({ blocker: () => (on.held ? "held" : undefined) }) as unknown as AutomationGate,
      sweeping: () => on.sweeping,
      inThisWindow: (views) => (on.elsewhere ? [] : views),
      sweep: (queue, cut) => void (asked.push(`sweep ${queue.map((v) => v.sessionId).join()}`), cuts.push(cut)),
      swept: kept.sweptReset,
    }),
    codex: codexFeature(kernel, { workspaceOnly: () => false, changed: () => void asked.push("codex changed") }),
  };
  return { on, settings, stored, kept, cuts, rows, load, stages, asked, features };
}

/** Refreshes one feature as runtime.ts does and returns its status in the health file. */
async function statusAfterRefresh<Input>(key: string, feature: SwitchableFeature<Input>, input: Input, during: () => void = () => {}): Promise<string> {
  const stages = stageGuard(() => {}, () => 1000);
  const registry = new FeatureRegistry<Input>(stages);
  registry.register(feature);
  registry.refresh(input);
  during();
  await new Promise((resolve) => setImmediate(resolve));
  return featureStatuses({ [key]: feature.enabled() }, stages.lastFailures(), 1000)[key];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const list of [rec.codex, rec.asks, rec.notes, rec.commands, rec.scripts]) list.length = 0;
  rec.answer = async () => undefined;
  fs.rmSync(HOME, { recursive: true, force: true });
});

it("the features carry the stage names the health file looks for", () => {
  for (const [key, feature] of Object.entries(build().features)) {
    expect(FEATURES[key]).toEqual({ stages: [feature.name] });
  }
});

describe("burn", () => {
  const HOUR = 3_600_000;

  it("scans at most every 5 s, and only while Claude is on", async () => {
    const { features: { burn }, on, asked } = build();
    expect([burn.shares(), burn.hogId()]).toEqual([null, null]);
    for (const [now, scans] of [[100, 1], [105, 1], [105.1, 2]]) {
      await burn.refresh?.({ now });
      expect(asked).toHaveLength(scans);
    }
    expect(burn.shares()).toEqual(new Map());
    on.claude = false;
    await burn.refresh?.({ now: 200 });
    expect(burn.enabled()).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it("keeps a listed window for the next start, ignores any other and opens a listed session", async () => {
    const { features: { burn }, stored, rows, asked } = build();
    stored.set("burnWindowMs", HOUR);
    void burn.start?.("activation");
    await burn.refresh?.({ now: 100 });
    burn.action("window", "12345");
    burn.action("window", String(5 * HOUR));
    await vi.waitFor(() => expect(asked).toEqual([`burn ${HOUR}`, `burn ${5 * HOUR}`]));
    expect(stored.get("burnWindowMs")).toBe(5 * HOUR);
    rows.push({ key: "claude:s1" } as SessionView);
    burn.action("open", "claude:gone");
    burn.action("open", "claude:s1");
    expect(asked.slice(2)).toEqual(["open claude:s1"]);
  });

  it("shows nothing once disposed, and a scan that throws puts burn in error in the health file", async () => {
    const closed = build();
    const last = closed.features.burn.refresh?.({ now: 100 });
    void closed.features.burn.dispose?.();
    await last;
    expect(closed.asked).toEqual([]);
    expect(await statusAfterRefresh("burn", build().features.burn, { now: 100 })).toBe("ok");
    vi.spyOn(BurnTracker.prototype, "refresh").mockRejectedValue(new Error("unreadable"));
    expect(await statusAfterRefresh("burn", build().features.burn, { now: 100 })).toBe("error");
  });
});

describe("codex", () => {
  const thread = { key: "codex:t1", provider: "codex", sessionId: "t1", title: "a thread" };
  const ready = (sessions: unknown[] = []) => ({ sessions, usage: null, health: { provider: "codex", state: "ready" } });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("hands out the last poll and asks for a redraw only when it brought other data", async () => {
    const { features: { codex }, asked } = build();
    expect(codex.snapshot().health.state).toBe("loading");
    for (const [snapshot, redraws] of [[ready([thread]), 1], [ready([thread]), 1], [ready(), 2]] as const) {
      const poll = codex.poll(true);
      rec.codex[0].answer(snapshot);
      await poll;
      expect(codex.snapshot()).toBe(snapshot);
      expect(asked).toHaveLength(redraws);
    }
    expect(rec.codex).toHaveLength(1);
  });

  it("follows its switch: off, a refresh starts nothing and a poll drops the connection", async () => {
    const { features: { codex }, on } = build();
    on.codex = false;
    expect(codex.enabled()).toBe(false);
    await codex.refresh?.({ now: 0 });
    expect(rec.codex).toEqual([]);
    on.codex = true;
    void codex.refresh?.({ now: 0 });
    expect(rec.codex).toHaveLength(1);
    on.codex = false;
    await codex.poll(true);
    expect(rec.codex[0].disposed).toBe(true);
  });

  it("drops the answer of a connection its settings replaced; codexPollSeconds alone keeps the connection", async () => {
    const { features: { codex }, asked } = build();
    void codex.poll(true);
    codex.configChanged((setting) => setting === "claudeSessionMonitor.codexPollSeconds");
    expect(rec.codex.map((c) => c.disposed)).toEqual([false]);
    codex.configChanged((setting) => setting === "claudeSessionMonitor.codexExecutable");
    expect(rec.codex.map((c) => c.disposed)).toEqual([true]);
    rec.codex[0].answer(ready([thread]));
    await settled();
    expect(codex.snapshot()).toMatchObject({ sessions: [], health: { state: "loading" } });
    expect(asked).toEqual([]);
  });

  it("an executable changed during a poll never starts an extra login without one", async () => {
    const { features: { codex }, settings } = build();
    settings.set("codexExtraHomes", ["/homes/second"]);
    settings.set("codexExecutable", "old");
    void codex.poll(true);
    settings.set("codexExecutable", "new");
    codex.configChanged((setting) => setting === "claudeSessionMonitor.codexExecutable");
    rec.codex[0].answer(ready());
    await settled();
    const poll = codex.poll(false);
    rec.codex.at(-1)!.answer(ready());
    await poll;
    expect(rec.codex.map((c) => [c.executable, c.home])).toEqual([["old", undefined], ["new", undefined], ["new", "/homes/second"]]);
  });

  it("polls the extra logins next to the main one, and dispose ends every connection for good", async () => {
    const { features: { codex }, settings } = build();
    settings.set("codexExtraHomes", ["/homes/second", "relative/is/ignored"]);
    const poll = codex.poll(true);
    rec.codex[0].answer(ready());
    await poll;
    expect(rec.codex.map((c) => c.home)).toEqual([undefined, "/homes/second"]);
    expect(codex.accounts().extras).toMatchObject([{ home: "/homes/second", health: { state: "ready" } }]);
    void codex.dispose?.();
    await codex.poll(true);
    expect(rec.codex.map((c) => c.disposed)).toEqual([true, true]);
  });

  it("a poll that throws puts codex in error in the health file", async () => {
    expect(await statusAfterRefresh("codex", build().features.codex, { now: 0 }, () => rec.codex[0].fail(new Error("gone")))).toBe("error");
    expect(await statusAfterRefresh("codex", build().features.codex, { now: 0 }, () => rec.codex[1].answer(ready()))).toBe("ok");
  });
});

describe("resets", () => {
  const status = (left: number): CedarEmber => ({
    eligible: true,
    ineligibleReason: null,
    atLimit: true,
    nextGrantId: null,
    grants: [{ id: "gift-full", resetsLeft: left, endsAt: null, clears: ["five_hour", "seven_day"], paused: false, usableNow: true, useRequiresLimit: false, type: "full", givesBackWeekly: false, unavailableReason: null }],
  });
  const file = path.join(MONITOR, `resets-${ACCOUNT}.json`);
  const card = { provider: "claude" as const, label: "Claude", active: true };

  /** A home with claude-switch and the Claude Code CLI, one reading of `left` resets, and a server that answers each claim in turn. */
  function claims(left: number, ...replies: Array<object | number /* an HTTP error */ | Error | Promise<never>>) {
    fs.mkdirSync(path.join(HOME, ".claude", "bin"), { recursive: true });
    fs.mkdirSync(MONITOR, { recursive: true });
    fs.mkdirSync(path.join(HOME, ".local", "share", "claude", "versions", "2.1.0"), { recursive: true });
    fs.writeFileSync(path.join(HOME, ".claude", "bin", "claude-switch"), "");
    const sent: Array<{ url: string; auth: string; body: { grant_id: string; request_id: string } }> = [];
    vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body: string }) => {
      sent.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      const reply = replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? new Error("no reply left");
      await (reply instanceof Promise && reply);
      const status = typeof reply === "number" ? reply : 200;
      return { ok: status === 200, status, headers: { get: () => null }, text: async () => JSON.stringify(reply) };
    });
    const built = build();
    const { resets } = built.features;
    resets.store(ACCOUNT, 1000, status(left));
    const kind = resets.payload([card]).accounts[0].kinds[0].kind;
    return { ...built, resets, sent, click: () => resets.use(`${ACCOUNT}|${kind}`, 7) };
  }
  const agree = async (text: string): Promise<string | undefined> => (text.startsWith("Use a ") ? "Use reset" : undefined);

  it("spends a reset only after the modal is confirmed, then keeps what is left and asks for fresh usage", async () => {
    const { resets, sent, asked, click } = claims(2, { result: "reset", resets_left: 1 });
    await click(); // dismissed
    expect(rec.asks).toHaveLength(1);
    expect([sent, asked]).toEqual([[], ["resets changed"]]);
    rec.answer = agree;
    await click();
    expect(sent).toMatchObject([{ url: `https://api.anthropic.com/api/organizations/${ORG}/reset_rate_limits`, auth: "Bearer token-a", body: { grant_id: "gift-full" } }]);
    expect(resets.payload([card])).toMatchObject({ total: 1, done: { at: 7 } });
    expect(fs.readFileSync(file, "utf8")).toBe(resetsFileText({ ts: 1000, status: status(1) }));
    expect(rec.commands).toEqual(["claudeSessionMonitor.refreshUsage"]);
  });

  it("repeats an unresolved claim under the same request id, and takes a new one after an answer", async () => {
    const { sent, click } = claims(3, new Error("network"), { result: "reset", resets_left: 2 }, { result: "reset", resets_left: 1 });
    rec.answer = agree;
    for (let i = 0; i < 3; i++) await click();
    const [first, again, next] = sent.map((s) => s.body.request_id);
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it("a reload during a claim, or another window, repeats it under the same request id", async () => {
    const { sent, click, stored } = claims(2, new Promise<never>(() => {}), { result: "reset", resets_left: 1 }, { result: "reset", resets_left: 0 });
    rec.answer = agree;
    void click(); // its window closes before the answer
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const reloaded = build(stored).features.resets;
    void reloaded.start?.("activation");
    for (let i = 0; i < 2; i++) await reloaded.use(`${ACCOUNT}|full`, 8);
    const [first, again, next] = sent.map((s) => s.body.request_id);
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it("the build that takes over in this window repeats it too, also when another window's write dropped the stored copy", async () => {
    const { sent, click, kept } = claims(2, new Error("network"), { result: "reset", resets_left: 1 });
    rec.answer = agree;
    await click();
    const next = build(new Map(), kept).features.resets;
    void next.start?.("activation");
    await next.use(`${ACCOUNT}|full`, 8);
    const [first, again] = sent.map((s) => s.body.request_id);
    expect(again).toBe(first);
  });

  it.each([401, 429])("an HTTP %i on the retry says nothing about the first try, so the next one repeats it too", async (refusal) => {
    const { sent, click } = claims(2, new Error("timeout"), refusal, { result: "reset", resets_left: 1 }, { result: "reset", resets_left: 0 });
    rec.answer = agree;
    for (let i = 0; i < 4; i++) await click();
    const [first, second, third, next] = sent.map((s) => s.body.request_id);
    expect([second, third]).toEqual([first, first]);
    expect(rec.asks.some((text) => text.includes("was not used"))).toBe(false);
    expect(next).not.toBe(first);
  });

  it("repeats an unresolved claim even when another window's write dropped the stored id", async () => {
    const { sent, click, stored } = claims(2, new Error("network"), { result: "reset", resets_left: 1 });
    rec.answer = agree;
    await click();
    stored.clear();
    await click();
    expect(sent[1].body.request_id).toBe(sent[0].body.request_id);
  });

  it("gives up an unresolved request id a day after its first try, so that no answer can block a grant for good", async () => {
    const { sent, click } = claims(2, { result: "unavailable" }, { result: "unavailable" }, { result: "reset", resets_left: 1 });
    rec.answer = agree;
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    for (const hours of [0, 23, 25]) {
      clock.mockReturnValue(start + hours * 3_600_000);
      await click();
    }
    const [first, sameDay, nextDay] = sent.map((s) => s.body.request_id);
    expect(sameDay).toBe(first);
    expect(nextDay).not.toBe(first);
  });

  it("repeats another window's newer claim, not its own older one", async () => {
    const { sent, click, stored } = claims(3, new Error("network"), { result: "reset", resets_left: 2 }, new Error("network"), { result: "reset", resets_left: 1 });
    rec.answer = agree;
    const other = build(stored).features.resets;
    void other.start?.("activation");
    await click();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    for (let i = 0; i < 2; i++) await other.use(`${ACCOUNT}|full`, 8); // settles the first claim, then makes one of its own
    await click();
    const [old, settled, newer, repeated] = sent.map((s) => s.body.request_id);
    expect(settled).toBe(old);
    expect(newer).not.toBe(old);
    expect(repeated).toBe(newer);
  });

  it("sends nothing, and says so, while the request id cannot be saved", async () => {
    const { sent, click, stored } = claims(2, { result: "reset", resets_left: 1 });
    rec.answer = agree;
    stored.set = (key, value) => {
      Map.prototype.set.call(stored, key, value); // VS Code changes its copy in memory before the write fails
      throw new Error("disk full");
    };
    for (let i = 0; i < 2; i++) await click();
    expect(sent).toEqual([]);
    expect(rec.asks.filter((text) => text === "Nothing was sent for the Full reset on a@x.com: its request id could not be saved.")).toHaveLength(2);
    stored.set = Map.prototype.set;
    await click();
    expect(sent).toHaveLength(1);
  });

  it("a second click while one waits for its confirmation claims nothing", async () => {
    const { sent, click } = claims(2, { result: "reset", resets_left: 1 });
    let confirm = (_pick: string): void => {};
    rec.answer = () => new Promise((resolve) => (confirm = resolve));
    const first = click();
    await click();
    expect(rec.asks).toHaveLength(1);
    expect(rec.notes).toEqual(["Limit resets: another reset is being used"]);
    confirm("Use reset");
    await first;
    expect(sent).toHaveLength(1);
  });

  it("asks nothing when claims are off (observer mode) or no reset is left", async () => {
    rec.answer = agree;
    const off = claims(2);
    off.on.claims = false;
    await off.click();
    const { resets, sent, asked } = claims(1);
    resets.store(ACCOUNT, 1001, status(0));
    await resets.use(`${ACCOUNT}|full`, 7);
    expect([rec.asks, sent, asked]).toEqual([[], [], ["resets changed"]]);
  });

  it("adopts a newer reading another window saved, at most every 30 s, and never an older one", () => {
    const { resets } = claims(3);
    const saved = (ts: number, left: number) => fs.writeFileSync(file, resetsFileText({ ts, status: status(left) }));
    const totals = [[999, 9, 100], [1001, 2, 130], [1001, 2, 130.1], [1002, 1, 131]].map(([ts, left, now]) => {
      saved(ts, left);
      void resets.refresh?.({ now });
      return resets.payload([card]).total;
    });
    expect(totals).toEqual([3, 3, 2, 2]);
    const reloaded = build().features.resets;
    void reloaded.start?.("activation"); // a reload shows the saved reading at once
    expect(reloaded.payload([card]).total).toBe(1);
  });

  it("without claude-switch it is off: the usage poll asks for no resets and nothing is saved", () => {
    const { resets, on } = claims(2);
    expect([resets.enabled(), resets.usageRequest("t").url.includes("cedar_ember")]).toEqual([true, true]);
    fs.rmSync(file);
    fs.rmSync(path.join(HOME, ".claude", "bin", "claude-switch"));
    resets.store(ACCOUNT, 2000, status(1));
    expect([resets.enabled(), resets.usageRequest("t").url.includes("cedar_ember"), fs.existsSync(file)]).toEqual([false, false, false]);
    on.claude = false;
    expect(resets.enabled()).toBe(false);
  });
});

describe("notifications", () => {
  const gauge = (pct: number) => [{ key: "session", label: "Session (5h)", pct, resetMs: null }];
  const GROUPS = { limited: ["limited", ""], busy: ["working", ""], waiting: ["attention", "waiting for you"], done: ["attention", ""] } as const; // bucket and sub
  const row = (key: string, group: keyof typeof GROUPS, over: object = {}) => {
    const [bucket, sub] = GROUPS[group];
    return { key, provider: "claude", sessionId: key, title: key, sub, bucket, lastActivityMs: Date.now(), ...over } as unknown as SessionView;
  };
  const toasts = () => [...rec.asks, ...rec.notes];

  it("stay silent about what the first refresh finds, then tell each change once", () => {
    const { features: { notifications } } = build();
    void notifications.refresh?.({ now: 1, allViews: [row("a", "waiting"), row("b", "limited")] });
    expect(toasts()).toEqual([]);
    for (const now of [2, 3]) void notifications.refresh?.({ now, allViews: [row("a", "limited"), row("b", "waiting"), row("late", "waiting")] });
    expect(toasts()).toEqual([expect.stringContaining('limited: "a"'), expect.stringContaining('waiting: "b"')]);
  });

  it("draw no link from a title", () => {
    const { features: { notifications } } = build();
    const views = (group: "busy" | "limited"): SessionView[] => [row("a", group, { title: "[x](command:y)" })];
    for (const group of ["busy", "limited"] as const) void notifications.refresh?.({ now: 1, allViews: views(group) });
    expect(toasts()).toEqual([expect.stringContaining("[x] (command:y)")]);
  });

  it("call a session stuck once it goes silent, not when it was found that way or while its processes work", () => {
    const { features: { notifications }, load } = build();
    const old = { lastActivityMs: Date.now() - 6 * 60_000 };
    const views = (over: object) => [row("found", "busy", old), row("busy", "busy", over), { ...row("remote", "busy", over), runsOn: "desk" }, row("silent", "busy", over)];
    load.set("busy", { cpu: 50, rssMb: 100 });
    void notifications.refresh?.({ now: 1, allViews: views({}) });
    for (const now of [2, 3]) void notifications.refresh?.({ now, allViews: views(old) });
    expect(toasts()).toEqual([expect.stringContaining("Possibly stuck: silent")]);
  });

  it("name the idle sessions that hold memory at most once an hour", () => {
    const { features: { notifications }, load } = build();
    const views = ["a", "b"].map((key) => row(key, "done", { lastActivityMs: 0 }));
    for (const v of views) load.set(v.key, { cpu: 0, rssMb: 1500 });
    for (const now of [10_000, 13_600, 13_601]) void notifications.refresh?.({ now, allViews: views });
    expect(rec.notes).toHaveLength(2);
    expect(rec.notes[0]).toContain("2 idle session(s)");
  });

  it("warn once per gauge over the threshold, and again only after it fell 5% below", () => {
    const { features: { notifications }, settings } = build();
    for (const pct of [84, 85, 90, 81, 90, 79, 85]) notifications.usage(gauge(pct));
    expect(rec.asks).toEqual(["⚠️ Claude usage: Session (5h) at 85%", "⚠️ Claude usage: Session (5h) at 85%"]);
    settings.set("usageWarnPercent", 0);
    notifications.usage(gauge(100));
    expect(rec.asks).toHaveLength(2);
  });

  it("one alert that throws leaves the others running and puts notifications in error in the health file", async () => {
    const { features: { notifications }, load, stages } = build();
    void notifications.refresh?.({ now: 1, allViews: [row("a", "busy"), row("b", "waiting")] });
    vi.spyOn(load, "get").mockImplementation(() => {
      throw new Error("no sample");
    });
    void notifications.refresh?.({ now: 2, allViews: [row("a", "busy"), row("b", "limited")] });
    expect(toasts()).toEqual([expect.stringContaining('limited: "b"')]);
    expect(featureStatuses({ notifications: true, sessions: true }, stages.lastFailures(), Date.now())).toMatchObject({ notifications: "error", sessions: "ok" });
  });

  it("a title with a NUL, which execFile refuses, still notifies", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { features: { notifications } } = build();
    for (const group of ["done", "waiting"] as const) void notifications.refresh?.({ now: 1, allViews: [row("a", group, { title: "a\0b" })] });
    expect(rec.scripts).toEqual([expect.stringContaining('"a b"')]);
  });

  it("a threshold that is no number alerts nothing", () => {
    const { features: { notifications }, settings, load } = build();
    for (const key of ["stuckAlertMinutes", "idleRamWarnMb", "usageWarnPercent"]) settings.set(key, "off");
    for (const key of ["a", "b"]) load.set(key, { cpu: 0, rssMb: 5000 });
    for (const group of ["done", "busy"] as const) void notifications.refresh?.({ now: 10_000, allViews: [row("a", "done", { lastActivityMs: 0 }), row("b", "done", { lastActivityMs: 0 }), row("c", group)] });
    notifications.usage(gauge(100));
    expect(toasts()).toEqual([]);
  });

  it("are off once every alert's own setting is off", () => {
    const { features: { notifications }, settings } = build();
    const off = { notifyOnWaiting: false, notifyOnLimited: false, stuckAlertMinutes: 0, idleRamWarnMb: 0, usageWarnPercent: 0 };
    for (const [key, value] of Object.entries(off)) {
      expect(notifications.enabled()).toBe(true);
      settings.set(key, value);
    }
    expect(notifications.enabled()).toBe(false);
    settings.set("notifyOnClosed", true);
    expect(notifications.enabled()).toBe(true);
  });
});

describe("auto-resume", () => {
  const RESET = Date.parse("2026-12-27T12:00:00Z");
  const session = (id: string, over: object = {}) =>
    ({ key: `claude:${id}`, provider: "claude", sessionId: id, title: id, sub: "", bucket: "limited", lastActivityMs: RESET - 3_600_000, capabilities: { bulkInput: true }, ...over }) as unknown as SessionView;

  /** Ten minutes before the reset, with one limited session listed. */
  function limited() {
    vi.useFakeTimers({ now: RESET - 600_000 });
    const built = build();
    built.rows.push(session("s1"));
    return { ...built, autoResume: built.features.autoResume, refresh: () => built.features.autoResume.refresh?.({ allViews: built.rows }) };
  }

  it("sweeps the limited sessions once, 90 s after the reset", () => {
    const { autoResume, rows, asked, refresh, kept, cuts } = limited();
    rows.push(session("done", { bucket: "attention" }));
    void refresh();
    expect(autoResume.sweepAt()).toBe(RESET + 90_000);
    vi.advanceTimersByTime(689_999);
    expect(asked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(asked).toEqual(["sweep s1"]);
    void refresh(); // still listed as limited: the same reset is not armed again
    expect(autoResume.sweepAt()).toBe(0);
    const next = build(new Map(), kept).features.autoResume; // nor by the build that takes over
    void next.refresh?.({ allViews: rows });
    expect(next.sweepAt()).toBe(0);
    cuts[0](); // the first build ended before its sweep was through
    void next.refresh?.({ allViews: rows });
    expect(next.sweepAt()).toBe(RESET + 90_000);
  });

  it("drops the sweep when nothing is limited any more, on cancel and at dispose", () => {
    for (const end of ["continued", "cancel", "dispose"]) {
      const { autoResume, rows, asked, refresh } = limited();
      void refresh();
      if (end === "continued") rows.length = 0;
      if (end === "continued") void refresh();
      if (end === "cancel") autoResume.cancel();
      if (end === "dispose") void autoResume.dispose?.();
      expect(autoResume.sweepAt()).toBe(0);
      vi.advanceTimersByTime(3_600_000);
      expect(asked).toEqual([]);
    }
  });

  it("starts nothing at the reset while a sweep runs, the gate holds it or no session is in this window", () => {
    for (const block of ["sweeping", "held", "elsewhere"] as const) {
      const { on, asked, refresh } = limited();
      on[block] = true;
      void refresh();
      vi.advanceTimersByTime(3_600_000);
      expect(asked).toEqual([]);
    }
  });

  it("a session's own choice counts over the setting, is reported on its row and ends with its limit", async () => {
    const { autoResume, on, rows, stored, refresh } = limited();
    on.autoResume = false;
    void refresh();
    expect([autoResume.sweepAt(), autoResume.enabled(), autoResume.wanted()]).toEqual([0, false, false]);
    await autoResume.set(rows[0], true);
    expect([autoResume.wanted(), autoResume.row(rows[0])]).toEqual([true, { enabled: true, at: (RESET + 90_000) / 1000 }]);
    rows[0] = session("s1", { bucket: "working" });
    void refresh();
    expect([autoResume.wanted(), autoResume.sweepAt(), autoResume.row(rows[0])]).toEqual([false, 0, null]);
    expect(stored.get("csm.autoResume.overrides")).toEqual({});
  });

  it("schedules nothing in observer mode", () => {
    const { autoResume, on, refresh } = limited();
    on.allowed = false;
    void refresh();
    expect([autoResume.enabled(), autoResume.sweepAt()]).toEqual([false, 0]);
  });
});
