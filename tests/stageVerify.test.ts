import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { expect, it } from "vitest";
import type { WindowHealth } from "../src/health";
import { stageRuntime } from "../src/stagedRuntime";
import { cutSessions, pending, stagedBuild, wayBack, worse, type Snapshot } from "../src/stageVerify";

const win = (over: Partial<WindowHealth> = {}): WindowHealth => ({ win: "a", pid: 7, version: "1", features: { sessions: "ok", codex: "ok" }, ...over }) as WindowHealth;
const lost = (n: number) => ({ rowCheck: { rows: 9, byName: 0, lost: Array(n).fill("x"), clicks: { right: 0, wrong: 0 } } });
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({ windows: [win()], sessions: new Map([["s1", 1], ["s2", 2], ["s3", 3], ["s4", 4], ["s5", 5]]), rows: 10, rowsAt: 1000, ...over });

const NOW = 1010;

it("keeps a build under which everything goes on", () => {
  expect(worse(snap(), snap({ windows: [win({ version: "2", ...lost(0) })], rows: 9 }), NOW)).toEqual([]);
  expect(worse(snap(), snap({ windows: [win({ version: "2", ...lost(2) })] }), NOW)).toEqual([]); // the build before had no row check to compare with
});
it("goes back for a new error, rows that no longer open, cut sessions and a list that is half gone", () => {
  expect(worse(snap(), snap({ windows: [win({ features: { sessions: "error", codex: "ok" } })] }), NOW)).toEqual(["window a: sessions in error"]);
  expect(worse(snap({ windows: [win({ features: { sessions: "ok", codex: "error" } })] }), snap({ windows: [win({ features: { sessions: "ok", codex: "error" } })] }), NOW)).toEqual([]);
  expect(worse(snap({ windows: [win(lost(1))] }), snap({ windows: [win(lost(3))] }), NOW)).toEqual(["window a: rows that cannot be opened"]);
  expect(worse(snap(), snap({ rows: 4 }), NOW)).toEqual(["half of the rows are gone"]);
  const after = snap({ sessions: new Map([["s1", 1], ["s2", 22], ["s3", 3]]) });
  expect(cutSessions(snap(), after)).toEqual(["s2", "s4", "s5"]);
  expect(worse(snap(), after, NOW)).toEqual(["sessions were cut off"]);
});
it("goes back when the extension host started anew, many sessions were cut among many, or the list is no longer written", () => {
  expect(worse(snap(), snap({ windows: [win({ pid: 8 })] }), NOW)).toEqual(["window a: its extension host started anew"]);
  const many = (n: number) => new Map(Array.from({ length: n }, (_, i) => [`s${i}`, i] as const));
  expect(worse(snap({ sessions: many(60) }), snap({ sessions: many(50) }), NOW)).toEqual(["sessions were cut off"]);
  expect(worse(snap(), snap(), NOW + 300)).toEqual(["the list is no longer written"]);
});
it("a window is checked once it runs the build and its row check is there", () => {
  const at = (w: WindowHealth[]) => pending(win(), snap({ windows: w }), "2");
  expect(at([])).toBe("gone"); // also for the moment between two builds
  expect(at([win()])).toBe("runs 1");
  expect(at([win({ version: "2" })])).toBe("no row check yet");
  expect(at([win({ version: "2", ...lost(0) })])).toBeUndefined();
});
it("does not go back for the one or two sessions that end by themselves", () => {
  expect(worse(snap(), snap({ sessions: new Map([["s1", 1], ["s2", 2], ["s3", 3]]) }), NOW)).toEqual([]);
});
it("goes back only to a build that passes the loader's checks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-stage-verify-"));
  try {
    expect(stagedBuild(dir)).toBeUndefined(); // nothing staged yet
    const { version, sha256 } = stageRuntime(dir, Buffer.from("// one"), "1.0.0", Date.now());
    expect(stagedBuild(dir)).toMatchObject({ version, source: "// one" });
    fs.writeFileSync(path.join(dir, `runtime-${sha256}.js`), "// changed by someone");
    expect(stagedBuild(dir)).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
it("goes back to what the windows run: the staged build, else the installed one, never an older staged one", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "csm-stage-home-"));
  try {
    const dir = path.join(home, "runtime");
    const { version } = stageRuntime(dir, Buffer.from("// staged"), "2.0.0", Date.now());
    const runs = (v: string) => snap({ windows: [win({ version: v })] });
    expect(wayBack(dir, runs(version), home)).toMatchObject({ source: "// staged" });
    expect(wayBack(dir, runs("3.0.0"), home)).toBeUndefined();
    const installed = path.join(home, ".vscode", "extensions", "softween.claude-code-session-monitor-3.0.0", "dist");
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "runtime.js"), "// installed");
    expect(wayBack(dir, runs("3.0.0"), home)).toMatchObject({ version: "3.0.0", source: "// installed" });
  } finally {
    fs.rmSync(home, { recursive: true });
  }
});
