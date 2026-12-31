import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  warnings: [] as any[][],
  executed: [] as string[],
}));

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({ get: (key: string) => env.config.get(key) }),
  },
  window: {
    showWarningMessage: async (...args: any[]) => {
      env.warnings.push(args);
      return undefined;
    },
  },
  commands: {
    executeCommand: async (id: string) => {
      env.executed.push(id);
    },
  },
}));

import {
  COUNTDOWN_MS,
  DailyReloader,
  NOT_NOW,
  PATIENCE_MS,
  QUIET_MS,
  RELOAD_COMMAND,
  SNOOZE_MS,
  TICK_MS,
  type ReloadKept,
  activateDailyReload,
  decide,
  inFlight,
  readReloadSettings,
  type DecisionInput,
} from "../src/dailyReload";
import { MEMORY_GAP_MS, NEAR_GAP_MS, type TabMemory } from "../src/tabMemory";
import { readLiveSessions, runningSessions } from "../src/wakeTabs";
import { WindowIdle, type WindowUse } from "../src/windowIdle";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const H = 3_600_000;
const MIN = 60_000;

const CALM: DecisionInput = {
  enabled: true,
  uptimeMs: 21 * H,
  afterMs: 20 * H,
  snoozedUntil: 0,
  nowMs: 1_000_000,
  working: 0,
  quietMs: QUIET_MS,
  busy: false,
  idleMs: 7 * MIN,
  idleMinMs: 5 * MIN,
};

describe("decide", () => {
  it("reloads only when every condition holds", () => {
    expect(decide(CALM)).toEqual({ action: "reload", detail: "up 21.0 h, idle 7 min, 0 working" });
  });

  it.each([
    ["off", { enabled: false }],
    ["young", { uptimeMs: 20 * H - 1 }],
    ["snoozed", { snoozedUntil: CALM.nowMs + 1 }],
    ["busy", { busy: true }],
    ["busy", { working: 2 }],
    ["busy", { quietMs: QUIET_MS - 1 }],
    ["user-active", { idleMs: 5 * MIN - 1 }],
    ["idle-unknown", { idleMs: undefined }],
  ] as const)("%s for %o", (action, over) => {
    expect(decide({ ...CALM, ...over }).action).toBe(action);
  });

  it("checks the clocks before the sessions: a young window is young whatever runs", () => {
    expect(decide({ ...CALM, uptimeMs: 0, working: 3, busy: true, idleMs: undefined }).action).toBe("young");
  });

  it("an idle minimum of 0 accepts any readable idle time, never an unreadable one", () => {
    expect(decide({ ...CALM, idleMinMs: 0, idleMs: 0 }).action).toBe("reload");
    expect(decide({ ...CALM, idleMinMs: 0, idleMs: undefined }).action).toBe("idle-unknown");
  });

  it("says why it waits", () => {
    expect(decide({ ...CALM, working: 2 }).detail).toBe("due (up 21.0 h), waiting (2 working)");
    expect(decide({ ...CALM, idleMs: 60_000 }).detail).toBe("due (up 21.0 h), waiting (input 1 min ago, needs 5 min)");
  });
});

describe("decide by memory", () => {
  const FULL = { limitGb: 7, gb: 9.1, loaded: 30, first: true };
  const HELD: DecisionInput = { ...CALM, uptimeMs: 5 * H, memory: FULL }; // 5 h up: far from the 20 h rule

  it("reloads at the limit, and says how much the tabs hold", () => {
    expect(decide(HELD)).toMatchObject({
      action: "reload",
      detail: "up 5.0 h, Claude Code tabs at 9.1 GB, limit 7 GB, idle 7 min, 0 working",
      notice: "the Claude Code tabs hold 9.1 GB of memory, limit 7 GB",
    });
    expect(decide({ ...HELD, memory: { ...FULL, gb: 7 } }).action).toBe("reload");
  });

  it.each([
    ["snoozed", { snoozedUntil: CALM.nowMs + 1 }],
    ["busy", { busy: true }],
    ["busy", { working: 2 }],
    ["busy", { quietMs: QUIET_MS - 1 }],
    ["user-active", { idleMs: 5 * MIN - 1 }],
    ["idle-unknown", { idleMs: undefined }],
    ["off", { enabled: false }],
  ] as const)("keeps every calm condition: %s for %o", (action, over) => {
    expect(decide({ ...HELD, ...over }).action).toBe(action);
  });

  it.each([
    ["off", undefined, "not due yet (up 5.0 h, due at 20.0 h)"],
    ["unreadable", { ...FULL, gb: undefined }, "not due yet (up 5.0 h, due at 20.0 h; memory of the Claude Code tabs unreadable)"],
    ["below", { ...FULL, gb: 6.9 }, "not due yet (up 5.0 h, due at 20.0 h; Claude Code tabs at 6.9 GB, limit 7 GB)"],
    ["no-tabs", { ...FULL, loaded: 0 }, "not due yet (up 5.0 h, due at 20.0 h; Claude Code tabs at 9.1 GB, limit 7 GB, none loaded in this window)"],
    ["no-tabs", { ...FULL, loaded: undefined }, "not due yet (up 5.0 h, due at 20.0 h; Claude Code tabs at 9.1 GB, limit 7 GB, this window's share unreadable)"],
    ["not-first", { ...FULL, first: false }, "not due yet (up 5.0 h, due at 20.0 h; Claude Code tabs at 9.1 GB, limit 7 GB, a window with more of them goes first)"],
  ] as const)("is not due when %s", (memory, input, detail) => {
    expect(decide({ ...HELD, memory: input })).toEqual({ action: "young", memory, detail });
  });

  it.each([
    [4, 6.4, MEMORY_GAP_MS],
    [1, 6.5, NEAR_GAP_MS],
  ])("needs %d h since the last reload at %d GB, which the hours rule does not", (h, gb, gapMs) => {
    const memory = { ...FULL, gb, limitGb: 5 };
    expect(gapMs).toBe(h * H);
    expect(decide({ ...HELD, memory, uptimeMs: h * H - 1 })).toMatchObject({ action: "young", memory: "early", detail: expect.stringContaining(`which counts from ${h} h up`) });
    expect(decide({ ...HELD, memory, uptimeMs: h * H }).action).toBe("reload");
    expect(decide({ ...HELD, uptimeMs: H, afterMs: H }).detail).toBe("up 1.0 h, idle 7 min, 0 working");
  });

  it("the hours rule stands whatever the memory reads", () => {
    for (const memory of [undefined, { ...FULL, gb: undefined }, { ...FULL, gb: 1 }, { ...FULL, first: false }]) {
      expect(decide({ ...CALM, memory })).toEqual({ action: "reload", detail: "up 21.0 h, idle 7 min, 0 working" });
    }
  });
});

describe("readReloadSettings", () => {
  it("takes the defaults for missing or broken values and keeps the minimums", () => {
    expect(readReloadSettings(() => undefined)).toEqual({ enabled: false, afterHours: 20, idleMinutes: 5, memoryGb: 5, turkish: false });
    const set: Record<string, unknown> = { dailyReload: true, dailyReloadAfterHours: 0, dailyReloadIdleMinutes: -3, dailyReloadMemoryGB: -1, closingStatusMarkers: true };
    expect(readReloadSettings((k) => set[k])).toEqual({ enabled: true, afterHours: 0.01, idleMinutes: 0, memoryGb: 0, turkish: true });
    const broken: Record<string, unknown> = { dailyReload: "yes", dailyReloadAfterHours: NaN, dailyReloadMemoryGB: "8" };
    expect(readReloadSettings((k) => broken[k])).toEqual({ enabled: false, afterHours: 20, idleMinutes: 5, memoryGb: 5, turkish: false });
  });
});

const OVER: TabMemory = { gb: 6.1, loaded: 30, first: true }; // over the 5 GB limit, under the 6.5 GB of the notice

/** A reloader on fake deps; `st` is read on every check. `kept`: what the build before left, when this one took over from it. */
function harness(kept: ReloadKept = { snoozedUntil: 0, noticeShown: false, asked: false }) {
  const st = {
    enabled: true,
    afterHours: 20,
    idleMinutes: 5,
    upAtStart: 21 * H + 10 * MIN,
    working: 0,
    idle: 10 * MIN as number | undefined,
    busy: false,
    choice: undefined as string | undefined | Promise<string>,
    memoryGb: 0,
    turkish: false,
    readMemory: async (): Promise<TabMemory> => OVER,
    cover: async (): Promise<void> => undefined,
    memoryReads: 0,
  };
  const logs: string[] = [];
  const warnings: string[] = [];
  const steps: string[] = [];
  let reloads = 0;
  const t0 = Date.now();
  const reloader = new DailyReloader({
    kept,
    log: (m) => logs.push(m),
    idleMs: async () => st.idle,
    working: async () => st.working,
    busy: () => st.busy,
    tabMemory: () => {
      st.memoryReads++;
      return st.readMemory();
    },
    settings: () => ({ enabled: st.enabled, afterHours: st.afterHours, idleMinutes: st.idleMinutes, memoryGb: st.memoryGb, turkish: st.turkish }),
    uptimeMs: () => st.upAtStart + Date.now() - t0,
    now: () => Date.now(),
    warn: async (text, ...buttons) => {
      warnings.push([text, ...buttons.map((b) => `[${b}]`)].join(" "));
      return st.choice;
    },
    cover: (turkish) => (steps.push(turkish ? "cover tr" : "cover"), st.cover()),
    uncover: () => void steps.push("uncover"),
    reload: async () => {
      steps.push("reload");
      reloads++;
    },
  });
  reloader.start();
  return { st, logs, warnings, steps, reloads: () => reloads, reloader, kept };
}

describe("DailyReloader", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("when calm: the notice after 2 quiet minutes, the reload 20 s later, exactly once", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(3 * TICK_MS); // ticks at 1, 2 and 3 min: quiet from the first, due at the third
    expect(h.warnings).toEqual(["Agent Session Monitor will reload this window in 20 s (daily reload, open 21.2 h). [Not now]"]);
    expect(h.reloads()).toBe(0);
    expect(h.reloader.busy()).toBe(true); // another build would forget the reload it announced
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
    expect(h.reloader.busy()).toBe(false);
    expect(h.reloads()).toBe(1);
    expect(h.logs.at(-1)).toMatch(/^daily reload: reloading window \(up 21\.2 h, idle 10 min, 0 working\)$/);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(h.reloads()).toBe(1);
    expect(h.warnings).toHaveLength(1);
    h.reloader.dispose();
  });

  it("a remote window: nothing acts while it is focused, active false, the user typing in a tab; unused for dailyReloadIdleMinutes it reloads", async () => {
    let win: WindowUse = { focused: true, active: false };
    const idle = new WindowIdle(() => win, () => Date.now());
    const h = harness();
    Object.defineProperty(h.st, "idle", { get: () => idle.idleMs() });
    await vi.advanceTimersByTimeAsync(3 * H);
    expect(h.warnings).toEqual([]);
    win = { focused: false, active: false };
    idle.observe();
    await vi.advanceTimersByTimeAsync(5 * MIN - 1_000);
    expect(h.warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(TICK_MS + COUNTDOWN_MS);
    expect(h.reloads()).toBe(1);
    h.reloader.dispose();
  });

  it.each([
    ["disabled", (st: ReturnType<typeof harness>["st"]) => (st.enabled = false)],
    ["young", (st: ReturnType<typeof harness>["st"]) => (st.upAtStart = 0)],
    ["a session working", (st: ReturnType<typeof harness>["st"]) => (st.working = 1)],
    ["the user active", (st: ReturnType<typeof harness>["st"]) => (st.idle = 30_000)],
    ["idle unknown", (st: ReturnType<typeof harness>["st"]) => (st.idle = undefined)],
    ["the extension busy", (st: ReturnType<typeof harness>["st"]) => (st.busy = true)],
  ])("never reloads with %s", async (_name, set) => {
    const h = harness();
    set(h.st);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(h.warnings).toEqual([]);
    expect(h.reloads()).toBe(0);
    h.reloader.dispose();
  });

  it("waits for 2 quiet minutes after the last working session", async () => {
    const h = harness();
    h.st.working = 2;
    await vi.advanceTimersByTimeAsync(2.5 * TICK_MS);
    h.st.working = 0; // seen 0 first at the 3 min tick
    await vi.advanceTimersByTimeAsync(2 * TICK_MS); // up to 4.5 min: quiet for 2 min only at 5
    expect(h.warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(0.5 * TICK_MS + COUNTDOWN_MS);
    expect(h.reloads()).toBe(1);
    h.reloader.dispose();
  });

  describe("the text tab in front of the Claude Code tabs", () => {
    it("comes right before the reload and goes 20 s later if the window is still there", async () => {
      const h = harness();
      h.st.turkish = true;
      await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS);
      expect(h.steps).toEqual(["cover tr", "reload"]);
      await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
      expect(h.steps).toEqual(["cover tr", "reload", "uncover"]);
      h.reloader.dispose();
    });

    it.each([
      ["a session starts working", (st: ReturnType<typeof harness>["st"]) => (st.working = 1)],
      ["the user comes back", (st: ReturnType<typeof harness>["st"]) => (st.idle = 0)],
      ["a tab automation starts", (st: ReturnType<typeof harness>["st"]) => (st.busy = true)],
    ])("%s while it opens: it goes again and the window stays", async (_name, set) => {
      const h = harness();
      h.st.cover = async () => void set(h.st);
      await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS);
      expect(h.steps).toEqual(["cover", "uncover"]);
      h.reloader.dispose();
    });

    it.each([
      ["fails", () => Promise.reject(new Error("no group")), 0, "no group"],
      ["never comes", () => new Promise<void>(() => undefined), 60_000, "not there after 60 s"],
    ])("%s: the window reloads all the same, and the log says so", async (_name, cover, wait, why) => {
      const h = harness();
      h.st.cover = cover;
      await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS + wait);
      expect(h.reloads()).toBe(1);
      expect(h.logs).toContain(`daily reload: no text tab in front, the memory may stay (${why})`);
      h.reloader.dispose();
    });
  });

  it("logs a decision only when its action changes", async () => {
    const h = harness();
    h.st.working = 2;
    await vi.advanceTimersByTimeAsync(10 * TICK_MS);
    expect(h.logs).toEqual(["daily reload: due (up 21.2 h), waiting (2 working)"]);
    h.reloader.dispose();
  });

  it("Not now snoozes for 60 minutes", async () => {
    const h = harness();
    h.st.choice = NOT_NOW;
    await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS);
    expect(h.reloads()).toBe(0);
    expect(h.logs).toContain("daily reload: not now, snoozed for 60 min");
    h.st.choice = undefined;
    await vi.advanceTimersByTimeAsync(SNOOZE_MS - COUNTDOWN_MS - TICK_MS);
    expect(h.warnings).toHaveLength(1);
    expect(h.reloads()).toBe(0);
    await vi.advanceTimersByTimeAsync(4 * TICK_MS + COUNTDOWN_MS); // the snooze ends, then 2 quiet minutes again
    expect(h.warnings).toHaveLength(2);
    expect(h.reloads()).toBe(1);
    h.reloader.dispose();
  });

  it("a session that starts working during the countdown cancels the reload", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(h.warnings).toHaveLength(1);
    h.st.working = 1;
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
    expect(h.reloads()).toBe(0);
    expect(h.logs.at(-1)).toBe("daily reload: due (up 21.2 h), waiting (1 working)");
    h.reloader.dispose();
  });

  describe("memory", () => {
    const over = () => {
      const h = harness();
      h.st.upAtStart = 0;
      h.st.memoryGb = 5;
      return h;
    };

    it("still over the limit right after a reload: nothing before 4 h, then the notice with the GB, and at most one reload per 4 h", async () => {
      const first = over();
      await vi.advanceTimersByTimeAsync(4 * H - TICK_MS);
      expect([first.warnings, first.reloads()]).toEqual([[], 0]);
      await vi.advanceTimersByTimeAsync(4 * TICK_MS); // due at 4 h, 2 quiet minutes, 20 s
      expect(first.warnings).toEqual(["Agent Session Monitor will reload this window in 20 s (the Claude Code tabs hold 6.1 GB of memory, limit 5 GB). [Not now]"]);
      expect(first.reloads()).toBe(1);
      first.reloader.dispose();
      const second = over(); // the window after that reload: a new extension host, the memory as before
      await vi.advanceTimersByTimeAsync(4 * H - TICK_MS);
      expect([second.warnings, second.reloads()]).toEqual([[], 0]);
      second.reloader.dispose();
    });

    it("near the crash size right after a reload: told after 5 min, reloaded at a calm moment from 1 h", async () => {
      const h = over();
      h.st.readMemory = async () => ({ ...OVER, gb: 6.5 });
      await vi.advanceTimersByTimeAsync(5 * MIN - TICK_MS);
      expect(h.warnings).toEqual([]);
      await vi.advanceTimersByTimeAsync(TICK_MS);
      expect(h.warnings).toEqual([expect.stringContaining("hold 6.5 GB of memory. Around 7.5 GB")]);
      await vi.advanceTimersByTimeAsync(H - 5 * MIN - TICK_MS);
      expect([h.warnings.length, h.reloads()]).toEqual([1, 0]);
      await vi.advanceTimersByTimeAsync(4 * TICK_MS); // due at 1 h, 2 quiet minutes, 20 s
      expect(h.reloads()).toBe(1);
      h.reloader.dispose();
    });

    it("2026-12-31, 6.0 GB 47 min after the reload and the crash at 3.4 h, never calm: the user is told in time", async () => {
      const h = over();
      h.st.working = 19;
      h.st.readMemory = async () => ({ ...OVER, gb: 6.0 });
      await vi.advanceTimersByTimeAsync(47 * MIN);
      expect(h.warnings).toEqual([]);
      h.st.readMemory = async () => ({ ...OVER, gb: 6.6 });
      await vi.advanceTimersByTimeAsync(3.4 * H - 47 * MIN);
      expect([h.warnings, h.reloads()]).toEqual([[expect.stringContaining("hold 6.6 GB of memory. Around 7.5 GB")], 0]);
      h.reloader.dispose();
    });

    it("waits 30 min for a window with more tabs, which may never be calm, then goes itself", async () => {
      const h = over();
      h.st.upAtStart = 5 * H;
      h.st.readMemory = async () => ({ ...OVER, first: false });
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect([h.warnings, h.reloads()]).toEqual([[], 0]);
      await vi.advanceTimersByTimeAsync(5 * TICK_MS); // its turn, 2 quiet minutes, 20 s
      expect(h.reloads()).toBe(1);
      h.reloader.dispose();
    });

    it("the 30 min start again once the memory was under the limit", async () => {
      const h = over();
      h.st.upAtStart = 5 * H;
      h.st.readMemory = async () => ({ ...OVER, first: false });
      await vi.advanceTimersByTimeAsync(20 * MIN);
      h.st.readMemory = async () => ({ ...OVER, gb: 4, first: false });
      await vi.advanceTimersByTimeAsync(2 * TICK_MS);
      h.st.readMemory = async () => ({ ...OVER, first: false });
      await vi.advanceTimersByTimeAsync(25 * MIN);
      expect([h.warnings, h.reloads()]).toEqual([[], 0]);
      h.reloader.dispose();
    });

    it("a minute with unreadable memory does not start the 30 min again", async () => {
      const h = over();
      h.st.upAtStart = 5 * H;
      h.st.readMemory = async () => ({ ...OVER, first: false });
      await vi.advanceTimersByTimeAsync(20 * MIN);
      h.st.readMemory = async () => ({ ...OVER, gb: undefined, first: false });
      await vi.advanceTimersByTimeAsync(TICK_MS);
      h.st.readMemory = async () => ({ ...OVER, first: false });
      await vi.advanceTimersByTimeAsync(14 * TICK_MS); // the rest of the 30 min, 2 quiet minutes, 20 s
      expect(h.reloads()).toBe(1);
      h.reloader.dispose();
    });

    it("a value that comes after the 15 s a check waits counts at the next check, until it is 3 minutes old", async () => {
      const h = over();
      h.st.readMemory = () => new Promise((resolve) => setTimeout(() => resolve(OVER), 16_000)); // two hidden remote windows, 2026-12-27
      await vi.advanceTimersByTimeAsync(MEMORY_GAP_MS + 5 * MIN + COUNTDOWN_MS);
      expect(h.reloads()).toBe(1);
      expect(h.logs.filter((l) => l.includes("unreadable"))).toHaveLength(1); // the very first check
      h.reloader.dispose();
      const silent = over();
      await vi.advanceTimersByTimeAsync(TICK_MS);
      silent.st.readMemory = () => new Promise(() => undefined);
      await vi.advanceTimersByTimeAsync(2 * TICK_MS);
      expect(silent.logs.some((l) => l.includes("unreadable"))).toBe(false);
      await vi.advanceTimersByTimeAsync(3 * TICK_MS);
      expect(silent.logs.at(-1)).toContain("unreadable");
      silent.reloader.dispose();
    });

    it("the hours rule reloads before those 4 h", async () => {
      const h = over();
      h.st.afterHours = 1;
      await vi.advanceTimersByTimeAsync(H + 4 * TICK_MS);
      expect(h.warnings).toEqual(["Agent Session Monitor will reload this window in 20 s (daily reload, open 1.0 h). [Not now]"]);
      expect(h.reloads()).toBe(1);
      h.reloader.dispose();
    });

    it("a value under the limit at the end of the countdown cancels the reload", async () => {
      const h = over();
      h.st.upAtStart = 5 * H;
      await vi.advanceTimersByTimeAsync(3 * TICK_MS);
      expect(h.warnings).toHaveLength(1);
      h.st.readMemory = async () => ({ ...OVER, gb: 4 });
      await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
      expect(h.reloads()).toBe(0);
      h.reloader.dispose();
    });

    it.each([
      ["fails", () => Promise.reject(new Error("no disk"))],
      ["never answers", () => new Promise<TabMemory>(() => undefined)],
    ])("a read that %s leaves the hours rule at work and makes nothing due itself", async (_name, readMemory) => {
      const young = over();
      Object.assign(young.st, { readMemory, upAtStart: 5 * H });
      await vi.advanceTimersByTimeAsync(10 * TICK_MS);
      expect([young.warnings, young.reloads()]).toEqual([[], 0]);
      young.reloader.dispose();
      const old = over();
      Object.assign(old.st, { readMemory, upAtStart: 21 * H });
      await vi.advanceTimersByTimeAsync(6 * TICK_MS);
      expect(old.reloads()).toBe(1);
      old.reloader.dispose();
    });

    it("logs the first readable value once, from 5 minutes after the start", async () => {
      const h = over();
      h.st.readMemory = async () => ({ ...OVER, gb: undefined });
      await vi.advanceTimersByTimeAsync(6 * TICK_MS);
      h.st.readMemory = async () => ({ ...OVER, gb: 4.2 });
      await vi.advanceTimersByTimeAsync(20 * TICK_MS);
      expect(h.logs.filter((l) => l.includes("after the start"))).toEqual(["daily reload: Claude Code tabs at 4.2 GB 7 min after the start"]);
      h.reloader.dispose();
    });

    it("says once why the limit does not count yet, again when the reason changes", async () => {
      const h = over();
      await vi.advanceTimersByTimeAsync(3 * TICK_MS);
      h.st.readMemory = async () => ({ ...OVER, gb: 3 });
      await vi.advanceTimersByTimeAsync(1.5 * TICK_MS);
      expect(h.logs).toEqual([
        "daily reload: not due yet (up 0.0 h, due at 20.0 h; Claude Code tabs at 6.1 GB, limit 5 GB, which counts from 4 h up)",
        "daily reload: not due yet (up 0.1 h, due at 20.0 h; Claude Code tabs at 3.0 GB, limit 5 GB)",
      ]);
      h.reloader.dispose();
    });

    it.each([["dailyReload off", { enabled: false }], ["the limit 0", { memoryGb: 0 }]])("%s: the memory is not even read", async (_name, off) => {
      const h = over();
      Object.assign(h.st, off);
      await vi.advanceTimersByTimeAsync(5 * H);
      expect([h.st.memoryReads, h.reloads()]).toEqual([0, 0]);
      h.reloader.dispose();
    });

    describe("over the limit and never calm", () => {
      /** 5 h up and over the limit from the first check, one session always working. */
      const never = (st: object = {}) => {
        const h = over();
        Object.assign(h.st, { upAtStart: 5 * H, working: 1 }, st);
        return h;
      };

      it("after 2 h one working session no longer holds the reload, and the notification names it", async () => {
        const h = never();
        await vi.advanceTimersByTimeAsync(PATIENCE_MS);
        expect([h.warnings, h.reloads()]).toEqual([[], 0]);
        await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS); // 2 h since the first check, 2 minutes with one at most, 20 s
        expect(h.warnings).toEqual(["Agent Session Monitor will reload this window in 20 s (the Claude Code tabs hold 6.1 GB of memory, limit 5 GB; 1 session still works and is cut off). [Not now]"]);
        expect(h.steps).toEqual(["cover", "reload"]);
        h.reloader.dispose();
      });

      it.each([
        ["two sessions work", { working: 2 }],
        ["someone types", { idle: MIN }],
        ["the idle time is unreadable", { idle: undefined }],
        ["a tab automation runs", { busy: true }],
        ["only the hours are over", { afterHours: 1, memoryGb: 0 }],
        ["the memory is most likely another window's: this one is due only after its 30 min", { readMemory: async () => ({ ...OVER, first: false }) }],
      ])("still waits when %s", async (_name, st) => {
        const h = never(st);
        await vi.advanceTimersByTimeAsync(6 * H);
        expect([h.warnings, h.reloads()]).toEqual([[], 0]);
        h.reloader.dispose();
      });

      it("a second session that starts during the countdown cancels the reload", async () => {
        const h = never();
        await vi.advanceTimersByTimeAsync(PATIENCE_MS + 3 * TICK_MS);
        expect(h.warnings).toHaveLength(1);
        h.st.working = 2;
        await vi.advanceTimersByTimeAsync(10 * TICK_MS);
        expect(h.steps).toEqual([]);
        h.reloader.dispose();
      });

      it("the 2 h start again once the memory was under the limit", async () => {
        const h = never();
        await vi.advanceTimersByTimeAsync(PATIENCE_MS - 5 * MIN);
        h.st.readMemory = async () => ({ ...OVER, gb: 4.9 });
        await vi.advanceTimersByTimeAsync(TICK_MS);
        h.st.readMemory = async () => OVER;
        await vi.advanceTimersByTimeAsync(PATIENCE_MS - MIN);
        expect(h.reloads()).toBe(0);
        await vi.advanceTimersByTimeAsync(5 * TICK_MS);
        expect(h.reloads()).toBe(1);
        h.reloader.dispose();
      });

      it("an unreadable minute does not start the 2 h again", async () => {
        const h = never();
        await vi.advanceTimersByTimeAsync(PATIENCE_MS - 10 * MIN);
        h.st.readMemory = async () => ({ ...OVER, gb: undefined });
        await vi.advanceTimersByTimeAsync(TICK_MS);
        h.st.readMemory = async () => OVER;
        await vi.advanceTimersByTimeAsync(13 * MIN);
        expect(h.reloads()).toBe(1);
        h.reloader.dispose();
      });
    });

    describe("close to the crash size", () => {
      const NOTICE = "The Claude Code tabs hold 6.5 GB of memory. Around 7.5 GB they can all turn grey. Reloading the window frees the memory but cuts off sessions that work; they continue when you return to their tabs. [Reload window]";
      /** 5 h up, two sessions working: never calm. */
      const near = (memory: Partial<TabMemory> = {}) => {
        const h = over();
        Object.assign(h.st, { upAtStart: 5 * H, working: 2, readMemory: async () => ({ ...OVER, gb: 6.5, ...memory }) });
        return h;
      };

      it("from 6.5 GB: one notice per window start, also when the value falls and rises again", async () => {
        const h = near();
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(h.warnings).toEqual([NOTICE]);
        expect(h.logs).toContain("daily reload: Claude Code tabs at 6.5 GB, close to the size at which they turn grey: notice shown");
        h.st.readMemory = async () => ({ ...OVER, gb: 4 });
        await vi.advanceTimersByTimeAsync(5 * TICK_MS);
        h.st.readMemory = async () => ({ ...OVER, gb: 9.3 });
        await vi.advanceTimersByTimeAsync(2 * H);
        expect([h.warnings, h.reloads()]).toEqual([[NOTICE], 0]);
        h.reloader.dispose();
      });

      it.each([
        ["below 6.5 GB", { gb: 6.4 }, {}],
        ["unreadable", { gb: undefined }, {}],
        ["another window goes first, also after its 30 min", { first: false }, {}],
        ["no tab is loaded here", { loaded: 0 }, {}],
        ["dailyReload is off", {}, { enabled: false }],
        ["the limit is 0", {}, { memoryGb: 0 }],
        ["the own limit is higher", { gb: 7.9 }, { memoryGb: 8 }],
      ])("no notice when %s", async (_name, memory, st) => {
        const h = near(memory);
        Object.assign(h.st, st);
        await vi.advanceTimersByTimeAsync(2 * H);
        expect(h.warnings).toEqual([]);
        h.reloader.dispose();
      });

      it("a higher own limit is where the notice starts", async () => {
        const h = near({ gb: 8 });
        h.st.memoryGb = 8;
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(h.warnings).toEqual([NOTICE.replace("6.5", "8.0")]);
        h.reloader.dispose();
      });

      it("no notice once the calm reload counts down", async () => {
        const h = near({ gb: 6.1 });
        h.st.working = 0;
        await vi.advanceTimersByTimeAsync(2.5 * TICK_MS);
        h.st.readMemory = async () => ({ ...OVER, gb: 9 });
        await vi.advanceTimersByTimeAsync(0.5 * TICK_MS + COUNTDOWN_MS);
        expect(h.warnings).toEqual(["Agent Session Monitor will reload this window in 20 s (the Claude Code tabs hold 9.0 GB of memory, limit 5 GB). [Not now]"]);
        expect(h.reloads()).toBe(1);
        h.reloader.dispose();
      });

      it("the button reloads right away when no session works, whoever types", async () => {
        const h = near();
        Object.assign(h.st, { working: 0, idle: 0, choice: "Reload window" });
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect([h.warnings, h.reloads()]).toEqual([[NOTICE], 1]);
        expect(h.logs.slice(-2)).toEqual(["daily reload: reload button pressed", "daily reload: reloading window (asked for, 0 working)"]);
        await vi.advanceTimersByTimeAsync(30 * MIN);
        expect(h.reloads()).toBe(1); // asked for once: a reload that did not happen is not tried again
        h.reloader.dispose();
      });

      it("the button does not wait for working sessions, only for a tab automation", async () => {
        const h = near();
        Object.assign(h.st, { choice: "Reload window", busy: true });
        await vi.advanceTimersByTimeAsync(3 * TICK_MS);
        expect([h.warnings, h.steps]).toEqual([[NOTICE], []]);
        h.st.busy = false;
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect([h.warnings, h.steps]).toEqual([[NOTICE], ["cover", "reload"]]);
        expect(h.logs.at(-1)).toBe("daily reload: reloading window (asked for, 2 working)");
        h.reloader.dispose();
      });

      it("the button: an automation that starts while the text tab opens is not cut off, the next check tries again", async () => {
        const h = near();
        Object.assign(h.st, { choice: "Reload window", cover: async () => void (h.st.busy = true) });
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(h.steps).toEqual(["cover", "uncover"]);
        h.st.cover = async () => undefined;
        h.st.busy = false;
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(h.steps).toEqual(["cover", "uncover", "cover", "reload"]);
        h.reloader.dispose();
      });

      it("a press while a check runs counts at the end of that check", async () => {
        const h = near();
        h.st.working = 0;
        h.st.idle = 0;
        let press: (button: string) => void = () => undefined;
        h.st.choice = new Promise<string>((resolve) => (press = resolve));
        await vi.advanceTimersByTimeAsync(1.5 * TICK_MS);
        h.st.readMemory = () => new Promise((resolve) => setTimeout(() => resolve(OVER), 10_000));
        await vi.advanceTimersByTimeAsync(0.5 * TICK_MS + 5_000);
        press("Reload window");
        await vi.advanceTimersByTimeAsync(4_000);
        expect(h.reloads()).toBe(0);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.reloads()).toBe(1);
        h.reloader.dispose();
      });

      it("speaks Turkish with closingStatusMarkers on", async () => {
        const h = near();
        Object.assign(h.st, { turkish: true, choice: "Pencereyi yenile" });
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(h.warnings).toEqual([
          "Claude sekmeleri 6,5 GB bellek tutuyor. 7,5 GB civarında hepsi griye dönebilir. Pencereyi yenilersen bellek boşalır; çalışan oturumlar yarıda kesilir, sekmelerine dönünce sürer. [Pencereyi yenile]",
        ]);
        h.reloader.dispose();
      });
    });
  });

  it("dispose stops a countdown in progress", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    h.reloader.dispose();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(h.reloads()).toBe(0);
  });
});

describe("another build takes over in the open window", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** 5 h up at 9 GB with two sessions working; `next` is the build that takes over from `h`. */
  const never = (kept?: ReloadKept) => {
    const h = harness(kept);
    Object.assign(h.st, { upAtStart: 5 * H, working: 2, memoryGb: 5, readMemory: async () => ({ ...OVER, gb: 9 }) });
    return h;
  };
  const next = (h: ReturnType<typeof harness>) => (h.reloader.dispose(), never(h.kept));

  it("the button of the notice it left on screen still reloads, and the notice does not come twice", async () => {
    const old = never();
    let press: (button: string) => void = () => {};
    old.st.choice = new Promise((r) => (press = r));
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(old.warnings).toHaveLength(1);
    const h = next(old);
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect([h.warnings, h.reloads()]).toEqual([[], 0]);
    press("Reload window");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reloader.busy()).toBe(true); // a third build waits for it
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect([old.reloads(), h.reloads()]).toEqual([0, 1]);
    h.reloader.dispose();
  });

  it("Not now still holds for its hour", async () => {
    const old = harness();
    old.st.choice = "Not now";
    await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS);
    expect(old.logs).toContain("daily reload: not now, snoozed for 60 min");
    old.reloader.dispose();
    const h = harness(old.kept);
    await vi.advanceTimersByTimeAsync(55 * TICK_MS);
    expect([h.warnings, h.reloads()]).toEqual([[], 0]);
    await vi.advanceTimersByTimeAsync(10 * TICK_MS);
    expect(h.reloads()).toBe(1);
    h.reloader.dispose();
  });

  it("the 2 hours over the limit go on", async () => {
    const old = never();
    old.st.working = 1;
    await vi.advanceTimersByTimeAsync(PATIENCE_MS - 10 * TICK_MS);
    const h = next(old);
    h.st.working = 1;
    await vi.advanceTimersByTimeAsync(20 * TICK_MS);
    expect([old.reloads(), h.reloads()]).toEqual([0, 1]);
    h.reloader.dispose();
  });
});

describe("activateDailyReload", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    env.config.clear();
    env.warnings.length = 0;
    env.executed.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const start = () => {
    const ctx = { subscriptions: [] as { dispose(): void }[] };
    activateDailyReload(ctx as any, { kept: { snoozedUntil: 0, noticeShown: false, asked: false }, log: () => {}, idleMs: async () => 0, working: async () => 0, busy: () => false, tabMemory: async () => ({ first: false }), cover: async () => void env.executed.push("cover"), uncover: () => {} });
    return ctx;
  };

  it("off by default: no notice and no reload", async () => {
    const ctx = start();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(env.warnings).toEqual([]);
    expect(env.executed).toEqual([]);
    for (const d of ctx.subscriptions) d.dispose();
  });

  it("on: warns with a Not now button, then runs Reload Window; dispose stops the checks", async () => {
    vi.spyOn(process, "uptime").mockReturnValue(3600);
    env.config.set("dailyReload", true);
    env.config.set("dailyReloadAfterHours", 0.5);
    env.config.set("dailyReloadIdleMinutes", 0);
    const ctx = start();
    expect(ctx.subscriptions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3 * TICK_MS + COUNTDOWN_MS);
    expect(env.warnings).toEqual([["Agent Session Monitor will reload this window in 20 s (daily reload, open 1.0 h).", NOT_NOW]]);
    expect(env.executed).toEqual(["cover", RELOAD_COMMAND]);
    for (const d of ctx.subscriptions) d.dispose();
    await vi.advanceTimersByTimeAsync(3 * H);
    expect(env.executed).toEqual(["cover", RELOAD_COMMAND]);
  });
});

describe("inFlight", () => {
  it("counts a session Claude Code calls busy although the panel shows its turn as over (background agents)", () => {
    expect(inFlight([{ sessionId: "a", status: "busy" }], [], new Set(["a"]))).toBe(1);
  });

  it("does not count a session Claude Code calls idle although the panel still shows it working", () => {
    expect(inFlight([{ sessionId: "a", status: "idle" }], ["a"], new Set(["a"]))).toBe(0);
  });

  it("falls back to the panel's working group for a session without a status", () => {
    expect(inFlight([{ sessionId: "a" }, { sessionId: "b" }], ["a"], new Set(["a", "b"]))).toBe(1);
    expect(inFlight([], ["c"], new Set(["c"]))).toBe(1);
  });

  it("leaves other windows' sessions out, and counts every session when ownership is unreadable", () => {
    const live = [{ sessionId: "mine", status: "busy" }, { sessionId: "theirs", status: "busy" }];
    expect(inFlight(live, ["theirs"], new Set(["mine"]))).toBe(1);
    expect(inFlight(live, [], undefined)).toBe(2);
  });
});

describe("runningSessions", () => {
  it("knows the sessions with a process, and says nothing while the record of one cannot be read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "running-"));
    try {
      fs.writeFileSync(path.join(dir, "11.json"), JSON.stringify({ pid: 11, sessionId: "one" }));
      fs.writeFileSync(path.join(dir, "12.json"), JSON.stringify({ pid: 12, sessionId: "over" }));
      fs.writeFileSync(path.join(dir, "13.json"), '{"pid": 13, "sess'); // half written
      expect(runningSessions(dir, (pid) => pid === 11)).toEqual(new Set(["one"]));
      expect(runningSessions(dir, (pid) => pid !== 12)).toBeUndefined();
      expect(runningSessions(path.join(dir, "none"))).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

describe("readLiveSessions", () => {
  it("carries the status Claude Code records for a session", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-live-"));
    try {
      fs.writeFileSync(path.join(dir, "11.json"), JSON.stringify({ pid: 11, sessionId: "busy-one", status: "busy" }));
      fs.writeFileSync(path.join(dir, "12.json"), JSON.stringify({ pid: 12, sessionId: "old-cli" }));
      expect(readLiveSessions(dir, () => true).map((s) => [s.sessionId, s.status])).toEqual([["busy-one", "busy"], ["old-cli", undefined]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
