import { describe, expect, it } from "vitest";
import { moveHere, startedIn, whereabouts, type MoveDeps, type Whereabouts } from "../src/openHere";

const SID = "212fb52d-3373-4757-aa11-2937eaa94e98";
const live = (status: string | undefined, pid = 10, sessionId = SID) => ({ sessionId, pid, entrypoint: "claude-vscode", status });

describe("whereabouts", () => {
  it("is closed when no process runs the session", () => {
    expect(whereabouts(SID, [live("idle", 11, "other")], false)).toEqual({ kind: "closed" });
  });
  it("is not closed while the pid its hook recorded runs", () => {
    expect(whereabouts(SID, [], true)).toEqual({ kind: "working" });
  });
  it("is movable while idle or waiting for an answer", () => {
    expect(whereabouts(SID, [live("idle")], true)).toEqual({ kind: "movable", pids: [10], asking: false });
    expect(whereabouts(SID, [live("waiting")], true)).toEqual({ kind: "movable", pids: [10], asking: true });
  });
  it("is working while any of its processes is busy or records no status", () => {
    expect(whereabouts(SID, [live("idle"), live("busy", 12)], true)).toEqual({ kind: "working" });
    expect(whereabouts(SID, [live(undefined)], true)).toEqual({ kind: "working" });
  });
});

describe("a session that a tab elsewhere would go on with", () => {
  it("is held, also while its own process is idle, but one of another Mac stays that Mac's", () => {
    for (const by of ["asleep", "served"] as const) {
      expect(whereabouts(SID, [], false, by)).toEqual({ kind: "held", by });
      expect(whereabouts(SID, [live("idle")], true, by)).toEqual({ kind: "held", by });
    }
    expect(whereabouts(SID, [{ ...live("idle"), remote: "main" }], false, "asleep")).toEqual({ kind: "remote", mac: "main" });
  });
  it("is neither stopped nor opened a second time, also when it fell asleep after the question", async () => {
    const movable: Whereabouts = { kind: "movable", pids: [10], asking: false };
    const asleep: Whereabouts = { kind: "held", by: "asleep" };
    const served: Whereabouts = { kind: "held", by: "served" };
    for (const [states, why] of [[[asleep], "a tab in another window has it open, asleep"], [[movable, asleep], "a tab in another window has it open, asleep"], [[served], "its tab is in the window of another Mac"]] as const) {
      const { deps, calls } = harness({}, [...states]);
      expect(await moveHere(deps)).toBe(why);
      expect(calls).toEqual([]);
    }
  });
});

describe("startedIn", () => {
  const file = `/Users/me/.claude/projects/-Users-me-Dev-my-repo/${SID}.jsonl`;
  it("matches the folder the transcript is filed under", () => {
    expect(startedIn("/Users/me/Dev/my.repo", file)).toBe(true);
    expect(startedIn("/Users/me/Dev", file)).toBe(false);
  });
  it("is false without a folder or a transcript", () => {
    expect(startedIn(undefined, file)).toBe(false);
    expect(startedIn("/Users/me/Dev/my.repo", undefined)).toBe(false);
  });
});

/** One session on pid 10 whose process exits 600 ms after the stop. */
function harness(over: Partial<MoveDeps> = {}, states: Whereabouts[] = [{ kind: "movable", pids: [10], asking: true }]) {
  const calls: string[] = [];
  let t = 0;
  let reads = 0;
  const deps: MoveDeps = {
    locate: () => states[Math.min(reads++, states.length - 1)],
    isClaude: async () => true,
    stop: (pid) => void calls.push(`stop ${pid}`),
    alive: () => t < 600,
    open: async () => void calls.push(`open at ${t}`),
    sleep: async (ms) => void (t += ms),
    now: () => t,
    ...over,
  };
  return { deps, calls };
}

describe("moveHere", () => {
  it("opens the session only after its process is gone", async () => {
    const { deps, calls } = harness();
    expect(await moveHere(deps)).toBeUndefined();
    expect(calls).toEqual(["stop 10", "open at 600"]);
  });
  it("opens a session that ended meanwhile without stopping anything", async () => {
    const { deps, calls } = harness({}, [{ kind: "closed" }]);
    expect(await moveHere(deps)).toBeUndefined();
    expect(calls).toEqual(["open at 0"]);
  });
  it("leaves a session alone that started working, also while its process was checked", async () => {
    const working: Whereabouts = { kind: "working" };
    for (const states of [[working], [{ kind: "movable", pids: [10], asking: false } as Whereabouts, working]]) {
      const { deps, calls } = harness({}, states);
      expect(await moveHere(deps)).toBe("it started working again");
      expect(calls).toEqual([]);
    }
  });
  it("stops nothing when the process went on to another conversation while it was checked", async () => {
    const movable = (pid: number): Whereabouts => ({ kind: "movable", pids: [pid], asking: false });
    for (const now of [{ kind: "closed" } as Whereabouts, movable(11)]) {
      const { deps, calls } = harness({}, [movable(10), now]);
      expect(await moveHere(deps)).toBe("its process changed meanwhile");
      expect(calls).toEqual([]);
    }
  });
  it("stops nothing when the pid is not a Claude process", async () => {
    const { deps, calls } = harness({ isClaude: async () => false });
    expect(await moveHere(deps)).toContain("could not be confirmed");
    expect(calls).toEqual([]);
  });
  it("does not open a second process when the first one stays", async () => {
    const { deps, calls } = harness({ alive: () => true });
    expect(await moveHere(deps)).toContain("did not end within 10 s");
    expect(calls).toEqual(["stop 10"]);
  });
});
