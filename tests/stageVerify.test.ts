import { expect, it } from "vitest";
import type { WindowHealth } from "../src/health";
import { cutSessions, worse, type Snapshot } from "../src/stageVerify";

const win = (over: Partial<WindowHealth> = {}): WindowHealth => ({ win: "a", version: "1", features: { sessions: "ok", codex: "ok" }, ...over }) as WindowHealth;
const lost = (n: number) => ({ rowCheck: { rows: 9, byName: 0, lost: Array(n).fill("x"), clicks: { right: 0, wrong: 0 } } });
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({ windows: [win()], sessions: new Map([["s1", 1], ["s2", 2], ["s3", 3], ["s4", 4], ["s5", 5]]), rows: 10, ...over });

it("keeps a build under which everything goes on", () => {
  expect(worse(snap(), snap({ windows: [win({ version: "2", ...lost(0) })], rows: 9 }))).toEqual([]);
  expect(worse(snap(), snap({ windows: [] }))).toEqual([]); // the window was closed
});
it("goes back for a new error, rows that no longer open, cut sessions and a list that is half gone", () => {
  expect(worse(snap(), snap({ windows: [win({ features: { sessions: "error", codex: "ok" } })] }))).toEqual(["window a: sessions in error"]);
  expect(worse(snap({ windows: [win({ features: { sessions: "ok", codex: "error" } })] }), snap({ windows: [win({ features: { sessions: "ok", codex: "error" } })] }))).toEqual([]);
  expect(worse(snap({ windows: [win(lost(1))] }), snap({ windows: [win(lost(3))] }))).toEqual(["window a: 3 rows cannot be opened, 1 before"]);
  expect(worse(snap(), snap({ rows: 4 }))).toEqual(["4 rows, 10 before"]);
  const after = snap({ sessions: new Map([["s1", 1], ["s2", 22], ["s3", 3]]) });
  expect(cutSessions(snap(), after)).toEqual(["s2", "s4", "s5"]);
  expect(worse(snap(), after)).toEqual(["3 of 5 sessions were cut off"]);
});
it("does not go back for the one or two sessions that end by themselves", () => {
  expect(worse(snap(), snap({ sessions: new Map([["s1", 1], ["s2", 2], ["s3", 3]]) }))).toEqual([]);
});
