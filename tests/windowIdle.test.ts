import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WindowIdle, type WindowUse } from "../src/windowIdle";

const HOUR = 3_600_000;

/** An idle clock over a fake window; `set` changes the window state and reports it, as VS Code's event does. */
function harness(initial: WindowUse) {
  let state = initial;
  const idle = new WindowIdle(() => state, () => Date.now());
  const set = (next: WindowUse): void => {
    state = next;
    idle.observe();
  };
  return { idle, set };
}

describe("WindowIdle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each<[string, WindowUse]>([
    ["focused and active", { focused: true, active: true }],
    ["focused, active false: typing in a Claude Code tab", { focused: true, active: false }],
    ["active without the focus", { focused: false, active: true }],
    ["focused where VS Code has no `active` (before 1.89)", { focused: true }],
  ])("is 0 however long the window is %s", (_name, use) => {
    const { idle } = harness(use);
    vi.advanceTimersByTime(10 * HOUR);
    expect(idle.idleMs()).toBe(0);
  });

  it("counts from the moment both are false, not from the last read", () => {
    const { idle, set } = harness({ focused: true, active: true });
    vi.advanceTimersByTime(HOUR);
    set({ focused: false, active: true });
    vi.advanceTimersByTime(40_000);
    expect(idle.idleMs()).toBe(0);
    set({ focused: false, active: false });
    vi.advanceTimersByTime(30_000);
    expect(idle.idleMs()).toBe(30_000);
    vi.advanceTimersByTime(5_000);
    expect(idle.idleMs()).toBe(35_000);
    set({ focused: true, active: false });
    expect(idle.idleMs()).toBe(0);
  });

  it("without `active` the focus alone counts", () => {
    const { idle, set } = harness({ focused: true });
    vi.advanceTimersByTime(HOUR);
    set({ focused: false });
    vi.advanceTimersByTime(20_000);
    expect(idle.idleMs()).toBe(20_000);
  });

  it("counts activation as just used, also in a window nobody is at", () => {
    const { idle } = harness({ focused: false, active: false });
    expect(idle.idleMs()).toBe(0);
    vi.advanceTimersByTime(15_000);
    expect(idle.idleMs()).toBe(15_000);
  });
});
