import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
  settings: [] as Array<(event: { affectsConfiguration(name: string): boolean }) => void>, // the configuration listeners
  commands: new Map<string, () => unknown>(), // the registered commands, without the disposed ones
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-scheduler-test-home" }; // never created: nothing to watch, only the poll timer
});
vi.mock("vscode", () => ({
  workspace: { onDidChangeConfiguration: (listener: (typeof rec.settings)[number]) => (rec.settings.push(listener), { dispose() {} }) },
  commands: { registerCommand: (id: string, run: () => unknown) => (rec.commands.set(id, run), { dispose: () => void rec.commands.delete(id) }) },
}));

import { HEALTH_EVERY_MS } from "../src/health";
import type { Kernel } from "../src/kernel/features";
import { commandRouter } from "../src/kernel/router";
import { createScheduler } from "../src/kernel/scheduler";
import { stageGuard } from "../src/safeStage";

/** A scheduler over one window; `calls` holds what it asked for, `on.work` is what a refresh waits for. */
function build() {
  const on = { pollMs: 2000, work: Promise.resolve() };
  const calls: string[] = [];
  const subscriptions: Array<{ dispose(): void }> = [];
  const stages = stageGuard(() => {});
  const kernel = { ctx: { subscriptions }, config: { pollMs: () => on.pollMs }, allowed: () => false } as unknown as Kernel;
  const scheduler = createScheduler(kernel, {
    stages,
    cycle: () => (calls.push("refresh"), on.work),
    switchPanelChanged: () => {},
    providersChanged: () => void calls.push("providers changed"),
  });
  return { on, calls, stages, scheduler, observe: () => void calls.push("observe"), close: () => subscriptions.forEach((s) => s.dispose()) };
}

const changeSetting = (name: string): void => rec.settings.forEach((listener) => listener({ affectsConfiguration: (asked) => asked === `claudeSessionMonitor.${name}` }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  rec.settings.length = 0;
});

it("polls at the interval of the setting, takes a new one at once and leaves no timer behind when the window closes", async () => {
  const { on, calls, scheduler, close } = build();
  const refreshes = (): number => calls.filter((c) => c === "refresh").length;
  scheduler.start(() => {});
  await vi.advanceTimersByTimeAsync(2000);
  expect(refreshes()).toBe(2); // the first one and the first poll
  on.pollMs = 5000;
  changeSetting("pollIntervalMs");
  await vi.advanceTimersByTimeAsync(4999);
  expect(refreshes()).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(refreshes()).toBe(3);
  expect(calls).not.toContain("providers changed");
  close();
  expect(vi.getTimerCount()).toBe(0);
});

it("a provider setting is dealt with first, then the panels refresh; any other setting does neither", () => {
  const { calls } = build();
  changeSetting("planLabels");
  expect(calls).toEqual([]);
  changeSetting("enableCodex");
  expect(calls).toEqual(["providers changed", "refresh"]);
});

it("the first look comes after the first refresh, the next ones every 30 s", async () => {
  const { on, calls, scheduler, observe } = build();
  let done = (): void => {};
  on.work = new Promise((resolve) => (done = resolve));
  on.pollMs = 10 * HEALTH_EVERY_MS;
  scheduler.start(observe);
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls).toEqual(["refresh"]);
  done();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual(["refresh", "observe"]);
  await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS);
  expect(calls).toEqual(["refresh", "observe", "observe"]);
});

it("a window that closes during its first refresh gets no look, and no refresh runs after it", async () => {
  const { on, calls, scheduler, observe, close } = build();
  let done = (): void => {};
  on.work = new Promise((resolve) => (done = resolve));
  scheduler.start(observe);
  close();
  done();
  await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS);
  await scheduler.refresh();
  expect(scheduler.disposed()).toBe(true);
  expect(calls).toEqual(["refresh"]);
});

it("a refresh that throws is timed and recorded, and the next one runs", async () => {
  const { on, calls, stages, scheduler } = build();
  on.work = Promise.reject(new Error("broke"));
  await scheduler.refresh();
  on.work = Promise.resolve();
  await scheduler.refresh();
  expect(calls).toEqual(["refresh", "refresh"]);
  expect(scheduler.times.count).toBe(2);
  expect([...stages.counts()]).toEqual([["refresh: Error: broke", 1]]);
});

it("the commands go away with the window", () => {
  const subscriptions: Array<{ dispose(): void }> = [];
  commandRouter({ subscriptions } as never)({ "a.one": () => 1, "a.two": () => 2 });
  expect([...rec.commands.keys()]).toEqual(["a.one", "a.two"]);
  subscriptions.forEach((s) => s.dispose());
  expect(rec.commands.size).toBe(0);
});
