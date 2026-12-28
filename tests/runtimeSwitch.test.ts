import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Build } from "../src/loadRuntime";
import { RuntimeSwitch } from "../src/runtimeSwitch";

const build = (version: string): Build => ({ id: version, version, file: `/${version}.js`, source: "" });
const [v1, v2, v3] = ["v1", "v2", "v3"].map(build);

interface Behaviour {
  throws?: string;
  refresh?: Promise<void>;
  settled?: Promise<void>;
  failed?: string[];
  stuck?: string; // stop() throws
}

function setup(how: Record<string, Behaviour> = {}) {
  const w = {
    how,
    events: [] as string[],
    log: [] as string[],
    busy: [] as string[],
    wanted: v1 as Build | string,
    lost: [] as string[],
    reject: (b: Build, why: string): void => void w.events.push(`reject ${b.version}: ${why}`),
  };
  const runtimes = new RuntimeSwitch(
    {
      start(b) {
        const { throws, refresh, settled, failed, stuck } = w.how[b.version] ?? {};
        w.events.push(`start ${b.version}`);
        if (throws) throw new Error(throws);
        return {
          log: (msg) => void w.log.push(`${b.version}| ${msg.replace(/in \d+ ms/, "in N ms")}`),
          busy: () => w.busy,
          failed: () => failed ?? [],
          firstRefresh: refresh ?? Promise.resolve(),
          settled: settled ?? Promise.resolve(),
          stop() {
            w.events.push(`stop ${b.version}`);
            if (stuck) throw new Error(stuck);
          },
        };
      },
      wanted: () => w.wanted,
      reject: (b, why) => w.reject(b, why),
      lost: (why) => void w.lost.push(why),
    },
    v1,
  );
  const take = async (b: Build | string): Promise<void> => {
    w.wanted = b;
    await runtimes.check();
  };
  return { w, runtimes, take };
}

const never = new Promise<void>(() => {});

describe("RuntimeSwitch", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("stops the old build before it starts the new one, and stays with a build that runs already", async () => {
    const { w, take } = setup();
    await take(v1);
    await take(v2);
    await take({ ...v2 });
    expect(w.events).toEqual(["start v1", "stop v1", "start v2"]);
    expect(w.log).toEqual(["v2| runtime: v1 -> v2 in N ms"]);
  });

  it("waits while something is under way, and says for what once", async () => {
    const { w, take } = setup();
    w.busy = ["typing sweep", "account switch"];
    await take(v2);
    await take(v2);
    expect(w.events).toEqual(["start v1"]);
    expect(w.log).toEqual(["v1| runtime: v2 waits for: typing sweep, account switch"]);
    w.busy = [];
    await take(v2);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2"]);
  });

  it("logs once why nothing is taken", async () => {
    const { w, take } = setup();
    await take("no manifest");
    await take("no manifest");
    expect(w.log).toEqual(["v1| runtime: no manifest"]);
  });

  it("goes back from a build that throws and does not try it again until it is staged anew", async () => {
    const { w, take } = setup({ v3: { throws: "broken" } });
    await take(v2);
    await take(v3);
    await take(v3);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2", "stop v2", "start v3", "reject v3: broken", "start v2"]);
    expect(w.log.at(-1)).toBe("v2| runtime: v3 failed, back on v2: broken");
    w.how = {};
    await take({ ...v3 }); // staged again: another object
    expect(w.events.slice(-2)).toEqual(["stop v2", "start v3"]);
  });

  it("goes back when the first refresh is not over within 30 s", async () => {
    const { w, take } = setup({ v2: { refresh: never } });
    const taken = take(v2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2"]);
    await vi.advanceTimersByTimeAsync(1);
    await taken;
    expect(w.events.slice(3)).toEqual(["stop v2", "reject v2: no first refresh within 30 s", "start v1"]);
  });

  it("stays with a build whose work in the background takes longer, unless some of it failed by then", async () => {
    const { w, take } = setup({ v2: { settled: never }, v3: { settled: never, failed: ["codex"] } });
    const slow = take(v2);
    await vi.advanceTimersByTimeAsync(30_000);
    await slow;
    expect(w.log).toEqual(["v2| runtime: v1 -> v2 in N ms"]);
    const failing = take(v3);
    await vi.advanceTimersByTimeAsync(30_000);
    await failing;
    expect(w.log.at(-1)).toBe("v2| runtime: v3 failed, back on v2: failed: codex");
  });

  it("lets a build that failed finish what it has under way, for 75 s at most", async () => {
    const { w, take } = setup({ v2: { failed: ["limits"] }, v3: { failed: ["limits"] } });
    w.wanted = v2;
    const first = take(v2);
    w.busy = ["remote command"];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2"]);
    w.busy = [];
    await vi.advanceTimersByTimeAsync(250);
    await first;
    expect(w.events.slice(3)).toEqual(["stop v2", "reject v2: failed: limits", "start v1"]);
    const second = take(v3);
    w.busy = ["remote command"];
    await vi.advanceTimersByTimeAsync(74_999);
    expect(w.events.at(-1)).toBe("start v3");
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(w.events.at(-1)).toBe("start v1");
  });

  it("goes back when a stage failed that did not fail before", async () => {
    const same = setup({ v1: { failed: ["codex"] }, v2: { failed: ["codex"] } });
    await same.take(v2);
    expect(same.w.events).toEqual(["start v1", "stop v1", "start v2"]);
    const worse = setup({ v1: { failed: ["codex"] }, v2: { failed: ["codex", "limits"] } });
    await worse.take(v2);
    expect(worse.w.events.slice(3)).toEqual(["stop v2", "reject v2: failed: limits", "start v1"]);
  });

  it("looks at nothing else while a change is under way", async () => {
    let over = (): void => {};
    const { w, runtimes, take } = setup({ v2: { refresh: new Promise((r) => (over = r)) } });
    const taken = take(v2);
    w.wanted = v3;
    await runtimes.check();
    expect(w.events).toEqual(["start v1", "stop v1", "start v2"]);
    over();
    await taken;
    await runtimes.check();
    expect(w.events.slice(3)).toEqual(["stop v2", "start v3"]);
  });

  it("a build that cannot be marked or does not close still makes way for the old one, and the log says so", async () => {
    const { w, take } = setup({ v1: { stuck: "v1 stuck" }, v2: { failed: ["limits"], stuck: "v2 stuck" } });
    w.reject = () => {
      throw new Error("disk full");
    };
    await take(v2);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2", "stop v2", "start v1"]);
    expect(w.log).toEqual(["v1| runtime: v2 failed, back on v1: failed: limits; v1 stuck; v2 stuck; disk full"]);
  });

  it("says so when neither build runs, and leaves it at that", async () => {
    const { w, runtimes, take } = setup({ v2: { throws: "broken" } });
    w.how.v1 = { throws: "gone" };
    await take(v2);
    expect(w.lost).toEqual(["v2 failed (broken), and so did going back to v1: gone"]);
    await take(v3);
    expect(w.events).toEqual(["start v1", "stop v1", "start v2", "reject v2: broken", "start v1"]);
    runtimes.dispose();
  });

  it("a window that closes during the trial stops the new build and starts nothing", async () => {
    let over = (): void => {};
    const { w, runtimes, take } = setup({ v2: { refresh: new Promise((r) => (over = r)), failed: ["limits"] } });
    const taken = take(v2);
    runtimes.dispose();
    over();
    await taken;
    await runtimes.check();
    expect(w.events).toEqual(["start v1", "stop v1", "start v2", "stop v2"]);
  });

  it("a first build that does not start throws to the loader", () => {
    expect(() => setup({ v1: { throws: "broken" } })).toThrow("broken");
  });
});
