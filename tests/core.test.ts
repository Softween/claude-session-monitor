import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  classifyLimit,
  parseResetToEpoch,
  formatReset,
  humanizeAge,
  parseTranscriptTail,
  parseClosingStatus,
  collectSessions,
  isPhantom,
  pidAlive,
  readHookStatuses,
  readMoves,
  cleanupEndedMonitorFiles,
  readEffortSettings,
  effectiveEffort,
  writeGlobalEffort,
  countBuckets,
  scanTokenUsage,
  readLimits,
  readLimitsHistory,
  appendLimitsHistory,
  readOfficialSnapshot,
  writeOfficialSnapshot,
  officialUsageFileFor,
  readAccountsFile,
  upsertActiveAccount,
  writeAccountsFile,
  type AccountsFile,
  type HookStatus,
  type RecentTranscript,
  type TxInfo,
} from "../src/core";
import { groupOf } from "../src/view";

// --- helpers ----------------------------------------------------------------

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "csm-test-"));
});
afterEach(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const NOW = Math.floor(Date.parse("2026-06-17T12:00:00.000Z") / 1000);
const iso = (sec: number) => new Date(sec * 1000).toISOString();

function writeTranscript(name: string, lines: unknown[]): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

// --- classifyLimit ----------------------------------------------------------

describe("classifyLimit", () => {
  it("detects a session limit and parses the reset clock", () => {
    const r = classifyLimit("You've hit your session limit · resets 1:50pm (Europe/Istanbul)", 429);
    expect(r?.kind).toBe("session");
    expect(r?.resetText).toBe("1:50pm");
  });
  it("detects the 5-hour limit as Claude Code words it since 2026-12", () => {
    const r = classifyLimit("You've hit your 5-hour limit · resets 1pm (Europe/Istanbul)", 429);
    expect(r?.kind).toBe("session");
    expect(r?.resetText).toBe("1pm");
  });
  it("tells the weekly limit and one model's own limit from the 5-hour one, with their dated reset", () => {
    const weekly = classifyLimit("You've hit your weekly limit · resets Dec 23 at 7am (Europe/Istanbul)", 429);
    expect([weekly?.kind, weekly?.label, weekly?.resetText]).toEqual(["weekly", "weekly limit", "Dec 23 at 7am"]);
    const fable = classifyLimit("You've hit your Fable limit · resets Dec 21 at 4pm (Europe/Istanbul). Switch to another model to continue.", 429);
    expect([fable?.kind, fable?.label, fable?.resetText]).toEqual(["model", "Fable limit", "Dec 21 at 4pm"]);
    const next = classifyLimit("You've hit your Opus 5.6 limit · resets 6am (Europe/Istanbul)", 429); // a family or version not seen yet
    expect([next?.kind, next?.label, next?.resetText]).toEqual(["model", "Opus 5.6 limit", "6am"]);
    const reached = classifyLimit("You've reached your Fable limit. Switch to another model to continue.", 429);
    expect([reached?.kind, reached?.label, reached?.resetText]).toEqual(["model", "Fable limit", undefined]);
    expect(classifyLimit("You've hit your monthly spend limit · /usage-credits to raise it", 429)).toBeNull();
  });
  it("detects a rate limit", () => {
    const r = classifyLimit("API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited", 429);
    expect(r?.kind).toBe("rate");
  });
  it("returns null for non-limit API errors", () => {
    expect(classifyLimit("API Error: 529 Overloaded", 529)).toBeNull();
    expect(classifyLimit("API Error: 500 Internal server error", 500)).toBeNull();
    expect(classifyLimit("", 429)).toBeNull();
  });
});

// --- parseResetToEpoch / formatReset ---------------------------------------

describe("parseResetToEpoch", () => {
  it("parses 12h and 24h clocks to a future epoch within a day", () => {
    const t = parseResetToEpoch("1:50pm", NOW);
    expect(t).toBeDefined();
    const remain = (t as number) - NOW;
    expect(remain).toBeGreaterThan(0);
    expect(remain).toBeLessThanOrEqual(25 * 3600);
    // 24h form resolves to the same instant as the 12h pm form
    expect(parseResetToEpoch("13:50", NOW)).toBe(t);
  });
  it("reads a clock without minutes, never a bare number", () => {
    expect(parseResetToEpoch("1pm", NOW)).toBe(parseResetToEpoch("13:00", NOW));
    expect(parseResetToEpoch("12 am", NOW)).toBe(parseResetToEpoch("0:00", NOW));
    expect(parseResetToEpoch("in 5 hours", NOW)).toBeUndefined();
  });
  it("rolls a passed time to the next day", () => {
    const t = parseResetToEpoch("1:50pm", NOW);
    const future = parseResetToEpoch("1:50pm", (t as number) + 600); // 10 min after it would have passed
    expect((future as number) - ((t as number) + 600)).toBeGreaterThan(23 * 3600);
  });
  it("reads a dated reset as that day, also once it has passed and across the new year", () => {
    const at = (y: number, mo: number, d: number, h: number, m = 0) => new Date(y, mo - 1, d, h, m).getTime() / 1000;
    expect(parseResetToEpoch("Dec 23 at 7am", at(2026, 12, 20, 18))).toBe(at(2026, 12, 23, 7));
    expect(parseResetToEpoch("Dec 23 at 7am", at(2026, 12, 23, 9))).toBe(at(2026, 12, 23, 7)); // passed: not tomorrow's
    expect(parseResetToEpoch("Dec 24 at 5:30pm", at(2026, 12, 20, 18))).toBe(at(2026, 12, 24, 17, 30));
    expect(parseResetToEpoch("Jan 2 at 7am", at(2026, 12, 29, 18))).toBe(at(2027, 1, 2, 7));
    expect(parseResetToEpoch("Dec 30 at 7am", at(2027, 1, 1, 9))).toBe(at(2026, 12, 30, 7));
    expect(parseResetToEpoch("Jan 2, 2027, 7am", at(2026, 12, 29, 18))).toBe(at(2027, 1, 2, 7));
    expect(parseResetToEpoch("Dec 45 at 7am", at(2026, 12, 20, 18))).toBeUndefined();
    expect(formatReset("Dec 23 at 7am", at(2026, 12, 20, 18))).toBe("Dec 23 at 7am (2d left)");
    expect(formatReset("Dec 23 at 7am", at(2026, 12, 23, 9))).toBe("Dec 23 at 7am (now)");
  });
  it("returns undefined for garbage and out-of-range", () => {
    expect(parseResetToEpoch("nope", NOW)).toBeUndefined();
    expect(parseResetToEpoch("25:99", NOW)).toBeUndefined();
  });
});

describe("formatReset", () => {
  it("shows a left countdown and passes garbage through", () => {
    expect(formatReset("1:50pm", NOW)).toMatch(/left\)$/);
    expect(formatReset("garbage", NOW)).toBe("garbage");
  });
});

// --- humanizeAge ------------------------------------------------------------

describe("humanizeAge", () => {
  it("formats seconds/minutes/hours/days", () => {
    expect(humanizeAge(30)).toBe("30s");
    expect(humanizeAge(90)).toBe("1m");
    expect(humanizeAge(3700)).toBe("1h");
    expect(humanizeAge(90000)).toBe("1d");
    expect(humanizeAge(-5)).toBe("");
  });
});

// --- parseTranscriptTail ----------------------------------------------------

describe("toolRefs (project tagging)", () => {
  it("keeps the paths and commands of tool calls, oldest first", () => {
    const use = (id: string, sec: number, input: Record<string, unknown>) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: "Bash", input }] },
      timestamp: iso(sec),
    });
    const tx = writeTranscript("refs.jsonl", [
      use("a", NOW - 30, { file_path: "/r/glossgo/glossgo-fund/a.ts", content: "ignored body" }),
      use("b", NOW - 20, { command: "cd /r/external/askdalam && ls" }),
      use("c", NOW - 10, { questions: [] }),
    ]);
    expect(parseTranscriptTail(tx).toolRefs).toEqual(["/r/glossgo/glossgo-fund/a.ts", "cd /r/external/askdalam && ls"]);
  });
});

describe("pending AskUserQuestion (askPending) and the notification type (notifType)", () => {
  const ask = (id: string, sec: number, name = "AskUserQuestion") => ({
    type: "assistant",
    entrypoint: "claude-vscode",
    cwd: "/repo",
    message: { content: [{ type: "text", text: "one question" }, { type: "tool_use", id, name, input: {} }], stop_reason: "tool_use" },
    timestamp: iso(sec),
  });
  const answer = (id: string, sec: number) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "answered" }] },
    timestamp: iso(sec),
  });

  it("is set while the newest tool_use is AskUserQuestion without a result", () => {
    const pending = writeTranscript("p.jsonl", [answer("old", NOW - 30), ask("q1", NOW - 20), { type: "attachment", timestamp: iso(NOW - 19) }]);
    expect(parseTranscriptTail(pending).askPending).toBe(true);
    const answered = writeTranscript("a.jsonl", [ask("q1", NOW - 20), answer("q1", NOW - 10)]);
    expect(parseTranscriptTail(answered).askPending).toBeUndefined();
    const otherTool = writeTranscript("o.jsonl", [ask("q1", NOW - 20), ask("b1", NOW - 15, "Bash")]);
    expect(parseTranscriptTail(otherTool).askPending).toBeUndefined();
    const unrelated = writeTranscript("u.jsonl", [ask("q1", NOW - 20), answer("someone-else", NOW - 10)]);
    expect(parseTranscriptTail(unrelated).askPending).toBe(true);
  });

  it("reaches the row, with the notification type only while the Notification is the newest signal", () => {
    const pending = writeTranscript("p.jsonl", [ask("q1", NOW - 20)]);
    const done = writeTranscript("d.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 5) },
    ]);
    const hooks = new Map<string, HookStatus>([
      ["q", { session_id: "q", state: "waiting", event: "Notification", notif_type: "permission_prompt", ts: NOW - 14, transcript_path: pending }],
      ["p", { session_id: "p", state: "waiting", event: "Notification", notif_type: "permission_prompt", ts: NOW - 4, transcript_path: done }],
      ["old", { session_id: "old", state: "waiting", event: "Notification", notif_type: "permission_prompt", ts: NOW - 30, transcript_path: done }],
      ["s", { session_id: "s", state: "idle", event: "Stop", ts: NOW - 4, transcript_path: done }],
    ]);
    const views = collectSessions({ now: NOW, hookStatuses: hooks, maxAgeSec: 3600, pidAlive: () => true });
    const by = (id: string) => views.find((v) => v.sessionId === id)!;
    expect([by("q").askPending, by("q").notifType, by("q").sub]).toEqual([true, "permission_prompt", "waiting for you"]);
    expect([by("p").askPending, by("p").notifType]).toEqual([undefined, "permission_prompt"]);
    expect(by("old").notifType).toBeUndefined(); // the end_turn line is newer than the notification
    expect(by("s").notifType).toBeUndefined();
  });
});

describe("parseTranscriptTail", () => {
  it("extracts title, entrypoint, cwd, and end_turn state (ignoring trailing meta)", () => {
    const p = writeTranscript("s1.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "first" }] }, timestamp: iso(NOW - 20) },
      { type: "assistant", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" }, timestamp: iso(NOW - 15) },
      { type: "user", message: { content: [{ type: "tool_result" }] }, timestamp: iso(NOW - 14) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 10) },
      { type: "ai-title", aiTitle: "My Session Title" },
      { type: "last-prompt", lastPrompt: "go" },
      { type: "attachment", attachment: { type: "hook_success" }, timestamp: iso(NOW - 9) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.title).toBe("My Session Title");
    expect(tx.entrypoint).toBe("claude-vscode");
    expect(tx.cwd).toBe("/repo");
    expect(tx.convKind).toBe("end_turn");
    expect(tx.limit).toBeUndefined();
    expect(tx.activityTs).toBeGreaterThanOrEqual(tx.convTs);
  });

  it("classifies a 429 session limit but not a 529 error", () => {
    const limited = writeTranscript("lim.jsonl", [
      { type: "user", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "x" }] }, timestamp: iso(NOW - 30) },
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50pm (Europe/Istanbul)" }] }, timestamp: iso(NOW - 10) },
    ]);
    const tx = parseTranscriptTail(limited);
    expect(tx.convKind).toBe("api_error");
    expect(tx.limit?.kind).toBe("session");
    expect(tx.limit?.resetText).toBe("1:50pm");

    const overloaded = writeTranscript("ov.jsonl", [
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 529, message: { content: [{ type: "text", text: "529 Overloaded" }] }, timestamp: iso(NOW - 10) },
    ]);
    const tx2 = parseTranscriptTail(overloaded);
    expect(tx2.convKind).toBe("api_error");
    expect(tx2.limit).toBeUndefined();
  });

  it("returns the cached object when the file is unchanged", () => {
    const p = writeTranscript("c.jsonl", [
      { type: "assistant", message: { content: [], stop_reason: "end_turn" }, timestamp: iso(NOW - 5) },
    ]);
    const a = parseTranscriptTail(p);
    const b = parseTranscriptTail(p, a);
    expect(b).toBe(a);
  });

  it("grows the window to find a conversational line hidden behind a huge last line", () => {
    const huge = "x".repeat(700 * 1024);
    const p = writeTranscript("huge.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "older" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 60) },
      { type: "user", message: { content: [{ type: "tool_result", content: huge }] }, timestamp: iso(NOW - 5) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.convKind).toBe("tool_result");
  });

  it("does not throw on a missing file", () => {
    const tx = parseTranscriptTail(path.join(tmp, "nope.jsonl"));
    expect(tx.convKind).toBe("none");
  });

  it("captures the model from the newest assistant line", () => {
    const p = writeTranscript("model.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", model: "claude-sonnet-5" }, timestamp: iso(NOW - 30) },
      { type: "user", message: { content: [{ type: "text", text: "next" }] }, timestamp: iso(NOW - 20) },
      { type: "assistant", message: { content: [{ type: "text", text: "b" }], stop_reason: "end_turn", model: "claude-opus-4-8" }, timestamp: iso(NOW - 10) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.model).toBe("claude-opus-4-8");
  });

  it("ignores a '<synthetic>' model (locally-injected line) and keeps the last real one", () => {
    const p = writeTranscript("synth.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "real" }], stop_reason: "end_turn", model: "claude-opus-4-8" }, timestamp: iso(NOW - 20) },
      { type: "assistant", message: { content: [{ type: "text", text: "API Error: Connection closed" }], stop_reason: "stop_sequence", model: "<synthetic>" }, timestamp: iso(NOW - 5) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.model).toBe("claude-opus-4-8");
  });

  it("recovers the ai-title record from the head of a transcript too long for the tail window", () => {
    const p = path.join(tmp, "long.jsonl");
    const filler = "y".repeat(2000);
    const lines: unknown[] = [{ type: "ai-title", aiTitle: "Head-scanned title" }];
    // Pad well past MAX_TAIL (512KB) with filler lines so the tail read never
    // reaches the ai-title record written at the top of the file.
    while (Buffer.byteLength(lines.map((l) => JSON.stringify(l)).join("\n")) < 600 * 1024) {
      lines.push({ type: "user", message: { content: [{ type: "text", text: filler }] }, timestamp: iso(NOW - 100) });
    }
    lines.push({ type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 5) });
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(fs.statSync(p).size).toBeGreaterThan(600 * 1024);

    const tx = parseTranscriptTail(p);
    expect(tx.title).toBe("Head-scanned title");
    expect(tx.convKind).toBe("end_turn");
  });

  it("carries the previous title forward on an unchanged-window re-parse without a head re-scan", () => {
    const p = path.join(tmp, "carry.jsonl");
    const filler = "z".repeat(2000);
    const lines: unknown[] = [{ type: "ai-title", aiTitle: "Carried title" }];
    while (Buffer.byteLength(lines.map((l) => JSON.stringify(l)).join("\n")) < 600 * 1024) {
      lines.push({ type: "user", message: { content: [{ type: "text", text: filler }] }, timestamp: iso(NOW - 100) });
    }
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const a = parseTranscriptTail(p);
    expect(a.title).toBe("Carried title");

    // Append a fresh tail line (changes mtime/size) so re-parse doesn't hit the
    // unchanged-file cache path, but the tail window still can't see the title.
    fs.appendFileSync(p, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 1) }) + "\n");
    const b = parseTranscriptTail(p, a);
    expect(b.title).toBe("Carried title");
    expect(b.convKind).toBe("end_turn");
  });
});

// --- collectSessions (bucket resolution) ------------------------------------

describe("collectSessions", () => {
  function run(hooks: HookStatus[], extra: RecentTranscript[]) {
    const map = new Map<string, HookStatus>();
    for (const h of hooks) map.set(h.session_id, h);
    return collectSessions({
      now: NOW,
      hookStatuses: map,
      extraTranscripts: extra,
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
    });
  }

  it("lists a limited session whose work went to a new tab in background, until the work is its own again", async () => {
    const user = (text: string, at: number, origin?: string) => ({ type: "user", entrypoint: "claude-vscode", cwd: "/repo", ...(origin ? { origin: { kind: origin } } : {}), message: { content: [{ type: "text", text }] }, timestamp: iso(at) });
    const reply = (at: number) => ({ type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(at) });
    const limit = (at: number) => ({ type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 1:30am (Europe/Istanbul)" }] }, timestamp: iso(at) });
    let n = 0;
    const group = async (lines: object[], mark?: string, takenBackAt?: number, status?: Partial<HookStatus>) => {
      const file = writeTranscript(`m${n++}.jsonl`, lines);
      const hook: HookStatus = { session_id: "m", state: "working", ts: NOW - 71, cwd: "/repo", transcript_path: file, ...status };
      const movedDir = fs.mkdtempSync(path.join(tmp, "moved-"));
      if (mark !== undefined) fs.writeFileSync(path.join(movedDir, "m.json"), mark);
      if (takenBackAt !== undefined) {
        fs.writeFileSync(path.join(movedDir, "m.back"), "");
        fs.utimesSync(path.join(movedDir, "m.back"), takenBackAt, takenBackAt);
      }
      const [v] = collectSessions({ now: NOW, hookStatuses: new Map([["m", hook]]), extraTranscripts: [], maxAgeSec: 86400, hideEndedOlderThanSec: 86400, showEnded: true, moved: await readMoves(["m"], movedDir) });
      return [groupOf(v), v.sub];
    };
    const moved = ["background", "moved to a new tab"];
    const mark = JSON.stringify({ ts: NOW - 50, to_name: "new tab" });
    const stopped = [user("q", NOW - 70, "human"), limit(NOW - 60)];
    expect(await group(stopped, mark)).toEqual(moved);
    for (const bad of [undefined, "{", "null", "{}", JSON.stringify({ ts: NOW - 80 })]) expect((await group(stopped, bad))[0]).toBe("limited");

    // What other sessions and timers still send to the old tab stops at the same limit: the work stays in the new one.
    const woken = [...stopped, user("<task-notification>", NOW - 40, "task-notification"), limit(NOW - 39), user("Another Claude session sent a message: hi", NOW - 30), limit(NOW - 29)];
    expect(await group(woken, mark)).toEqual(moved);
    expect(await group(woken, mark, NOW - 55)).toEqual(moved); // taken back before this move
    expect((await group(woken, mark, NOW - 45))[0]).toBe("limited"); // `continuity resume` after it

    // The user wrote in the old tab: nobody read it until relay passed it on (`passed`).
    const written = [...stopped, user("one more thing", NOW - 40, "human"), limit(NOW - 39)];
    expect((await group(written, mark))[0]).toBe("limited");
    expect(await group(written, JSON.stringify({ ts: NOW - 50, to_name: "new tab", passed: NOW - 35 }))).toEqual(moved);

    // It went on by itself and stopped again.
    expect((await group([...stopped, user("go", NOW - 40, "peer"), reply(NOW - 30), limit(NOW - 20)], mark))[0]).toBe("limited");

    // It handed its work over itself: its answers to other sessions change nothing, the user's prompt or a question does.
    const relayed = JSON.stringify({ ts: NOW - 50, to_name: "new tab", kind: "relay" });
    const answered = [...stopped, user("go", NOW - 40, "peer"), reply(NOW - 30)];
    expect(await group(answered, relayed)).toEqual(moved);
    expect(await group(answered, mark)).toEqual(["done", "your turn"]);
    expect(await group([...answered, user("wait", NOW - 20, "human"), reply(NOW - 10)], relayed)).toEqual(["done", "your turn"]);
    const ask = { type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: {} }], stop_reason: "tool_use" }, timestamp: iso(NOW - 25) };
    expect((await group([...answered, ask], relayed))[1]).not.toBe("moved to a new tab");

    // A window reload after the move, or a turn left open: the old tab is neither interrupted nor working.
    const reloaded: Partial<HookStatus> = { state: "idle", event: "SessionStart", ts: NOW - 5 };
    const cut = [...stopped, user("<task-notification>", NOW - 40, "task-notification")];
    expect((await group(cut, undefined, undefined, reloaded))[1]).toBe("interrupted");
    expect(await group(cut, mark, undefined, reloaded)).toEqual(moved);
    expect(await group(cut, mark)).toEqual(moved);
    // A closed one stays closed.
    expect(await group(stopped, mark, undefined, { state: "ended", event: "SessionEnd", ts: NOW - 5 })).toEqual(["ended", "ended"]);
  });

  it("resolves your-turn, waiting, limited, working and filters sdk/observer", () => {
    const yourTurn = writeTranscript("a.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 40) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 30) },
    ]);
    const limited = writeTranscript("b.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 40) },
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50pm (Europe/Istanbul)" }] }, timestamp: iso(NOW - 20) },
    ]);
    const working = writeTranscript("c.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 5) },
      { type: "assistant", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" }, timestamp: iso(NOW - 2) },
    ]);
    const subagent = writeTranscript("d.jsonl", [
      { type: "user", entrypoint: "sdk-py", cwd: "/repo", message: { content: [{ type: "text", text: "review" }] }, timestamp: iso(NOW - 5) },
    ]);
    const observer = writeTranscript("e.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/Users/x/.claude-mem/observer-sessions", message: { content: [{ type: "text", text: "observe" }] }, timestamp: iso(NOW - 5) },
    ]);

    const hooks: HookStatus[] = [
      { session_id: "a", state: "idle", ts: NOW - 29, cwd: "/repo", transcript_path: yourTurn },
      { session_id: "b", state: "working", ts: NOW - 41, cwd: "/repo", transcript_path: limited }, // hook older than the limit line
      { session_id: "c", state: "working", ts: NOW - 5, cwd: "/repo", transcript_path: working },
      { session_id: "w", state: "waiting", ts: NOW - 1, cwd: "/repo", transcript_path: yourTurn, message: "needs permission" },
      { session_id: "d", state: "working", ts: NOW - 5, cwd: "/repo", transcript_path: subagent },
      { session_id: "e", state: "working", ts: NOW - 5, cwd: "/Users/x/.claude-mem/observer-sessions", transcript_path: observer },
    ];
    const views = run(hooks, []);
    const by = (id: string) => views.find((v) => v.sessionId === id);

    expect(by("a")?.bucket).toBe("attention");
    expect(by("a")?.sub).toBe("your turn");

    expect(by("b")?.bucket).toBe("limited");
    expect(by("b")?.sub).toBe("session limit");
    expect(by("b")?.resetText).toBe("1:50pm");

    expect(by("c")?.bucket).toBe("working");

    expect(by("w")?.bucket).toBe("attention");
    expect(by("w")?.sub).toBe("waiting for you");

    // sdk-py subagent and observer-sessions are filtered out
    expect(by("d")).toBeUndefined();
    expect(by("e")).toBeUndefined();
  });

  it("includes transcript-only sessions discovered via extraTranscripts", () => {
    const p = writeTranscript("f.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 6) },
      { type: "ai-title", aiTitle: "Discovered" },
    ]);
    const st = fs.statSync(p);
    const views = run([], [{ sessionId: "f", path: p, mtimeMs: st.mtimeMs }]);
    expect(views.find((v) => v.sessionId === "f")?.title).toBe("Discovered");
  });

  it("forgets the cached parse of a transcript no hook record or recent scan names any more", () => {
    const lines = [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 6) },
    ];
    const hooked = writeTranscript("hooked.jsonl", lines);
    const recent = writeTranscript("recent.jsonl", lines);
    const txCache = new Map<string, TxInfo>();
    const collect = (hooks: HookStatus[], extra: RecentTranscript[]) =>
      collectSessions({
        now: NOW,
        hookStatuses: new Map(hooks.map((h) => [h.session_id, h])),
        extraTranscripts: extra,
        txCache,
        maxAgeSec: 24 * 3600,
        hideEndedOlderThanSec: 24 * 3600,
      });
    const hook: HookStatus = { session_id: "hooked", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: hooked };
    const scanned: RecentTranscript = { sessionId: "recent", path: recent, mtimeMs: fs.statSync(recent).mtimeMs };

    collect([hook], [scanned]);
    expect([...txCache.keys()].sort()).toEqual([hooked, recent].sort());
    const kept = txCache.get(hooked);

    collect([hook], []); // the recent scan no longer lists it
    expect([...txCache.keys()]).toEqual([hooked]);
    expect(txCache.get(hooked)).toBe(kept); // unchanged file: the same cached parse

    collect([], []); // the hook record is gone too
    expect(txCache.size).toBe(0);
  });

  it("a malformed hook record (a non-string cwd) drops only its own session, and is reported", () => {
    const good = writeTranscript("good.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 40) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 30) },
    ]);
    const bad = writeTranscript("bad.jsonl", [
      { type: "user", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 40) },
    ]);
    const hooks = new Map<string, HookStatus>([
      ["good", { session_id: "good", state: "idle", ts: NOW - 29, cwd: "/repo", transcript_path: good }],
      ["bad", { session_id: "bad", state: "idle", ts: NOW - 29, cwd: 42 as unknown as string, transcript_path: bad }],
    ]);
    const failed: string[] = [];
    const views = collectSessions({
      now: NOW,
      hookStatuses: hooks,
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
      onError: (sessionId) => failed.push(sessionId),
    });
    expect(views.map((v) => v.sessionId)).toEqual(["good"]);
    expect(failed).toEqual(["bad"]);
  });

  it("rejects a machine-blob hook.prompt/lastPrompt and falls through the title chain", () => {
    const p = writeTranscript("blob.jsonl", [
      {
        type: "user",
        entrypoint: "claude-vscode",
        cwd: "/repo",
        message: { content: [{ type: "text", text: "q" }] },
        timestamp: iso(NOW - 8),
      },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 6) },
      { type: "last-prompt", lastPrompt: "<task-notification>\n<task-id>abc</task-id>\n</task-notification>" },
    ]);
    const hooks: HookStatus[] = [
      { session_id: "blob", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: p, prompt: "<system-reminder>ignored</system-reminder>" },
    ];
    const views = run(hooks, []);
    const v = views.find((x) => x.sessionId === "blob");
    // no clean candidate survived -> falls back to the "session <id>" placeholder,
    // which is still the sole (self-)match candidate.
    expect(v?.title).toBe("session blob");
    expect(v?.matchLabels).toEqual(["session blob"]);
  });

  it("surfaces every cleaned title candidate on matchLabels for tolerant tab matching", () => {
    const p = writeTranscript("multi.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 6) },
      { type: "ai-title", aiTitle: "AI Title" },
      { type: "last-prompt", lastPrompt: "last prompt text" },
    ]);
    const hooks: HookStatus[] = [
      { session_id: "multi", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: p, prompt: "hook prompt text" },
    ];
    const views = run(hooks, []);
    const v = views.find((x) => x.sessionId === "multi");
    expect(v?.title).toBe("AI Title");
    expect(v?.matchLabels).toEqual(["AI Title", "hook prompt text", "last prompt text"]);
  });

  it("reads the account a session is bound to from its newest session-owner row", () => {
    const p = writeTranscript("owner.jsonl", [
      { type: "session-owner", accountUuid: "first", sessionId: "owner" },
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) },
      { type: "session-owner", accountUuid: "second", sessionId: "owner" },
      { type: "session-owner", accountUuid: 7 },
    ]);
    expect(run([{ session_id: "owner", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: p }], []).find((x) => x.sessionId === "owner")?.ownerId).toBe("second");
  });

  it("shows a session under its tab name (relay title, /rename), with the AI title in the tooltip and still matched", () => {
    const p = writeTranscript("renamed.jsonl", [
      { type: "custom-title", customTitle: "GLOSSGO s1 - fundeep profil", sessionId: "renamed" },
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 6) },
      { type: "ai-title", aiTitle: "Glossgo UpsideTail investor preparation" },
    ]);
    const hooks: HookStatus[] = [{ session_id: "renamed", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: p }];
    const v = run(hooks, []).find((x) => x.sessionId === "renamed");
    expect(v?.title).toBe("GLOSSGO s1 - fundeep profil");
    expect(v?.aiTitle).toBe("Glossgo UpsideTail investor preparation"); // the one a remote snapshot may carry
    expect(v?.tooltip).toContain("about: Glossgo UpsideTail investor preparation");
    expect(v?.matchLabels).toEqual(["GLOSSGO s1 - fundeep profil", "Glossgo UpsideTail investor preparation"]);
  });

  it("flags the title as an AI title only when it comes from the ai-title record", () => {
    const user = { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 8) };
    const withAi = writeTranscript("flag-ai.jsonl", [user, { type: "ai-title", aiTitle: "Parser refactor" }]);
    const lastPrompt = { type: "last-prompt", lastPrompt: "my private prompt" };
    const hookPrompt = writeTranscript("flag-hook.jsonl", [user, lastPrompt]);
    const lastOnly = writeTranscript("flag-last.jsonl", [user, lastPrompt]);
    const views = run(
      [
        { session_id: "flag-ai", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: withAi, prompt: "hook prompt" },
        { session_id: "flag-hook", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: hookPrompt, prompt: "hook prompt" },
        { session_id: "flag-last", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: lastOnly },
      ],
      [],
    );
    const pick = (id: string) => views.find((x) => x.sessionId === id);
    expect([pick("flag-ai")?.title, pick("flag-ai")?.aiTitle]).toEqual(["Parser refactor", "Parser refactor"]);
    expect([pick("flag-hook")?.title, pick("flag-hook")?.aiTitle]).toEqual(["hook prompt", undefined]);
    expect([pick("flag-last")?.title, pick("flag-last")?.aiTitle]).toEqual(["my private prompt", undefined]);
  });
});

describe("readEffortSettings / effort + model surfacing", () => {
  it("reads the effort keys from a settings.json, tolerating missing/broken files", () => {
    const good = path.join(tmp, "settings.json");
    fs.writeFileSync(
      good,
      JSON.stringify({
        effortLevel: "xhigh",
        maxEffortLevel: "max",
        env: { CLAUDE_CODE_EFFORT_LEVEL: "max" },
        modelSettings: { "claude-fable-5-1": { effortLevel: "high", maxEffortLevel: "xhigh" } },
        other: 1,
      }),
    );
    expect(readEffortSettings(good)).toEqual({
      env: "max",
      level: "xhigh",
      cap: "max",
      models: { "claude-fable-5-1": { effortLevel: "high", maxEffortLevel: "xhigh" } },
    });

    const empty = path.join(tmp, "settings-empty.json");
    fs.writeFileSync(empty, JSON.stringify({ theme: "dark" }));
    expect(readEffortSettings(empty)).toEqual({ models: {} });

    fs.writeFileSync(good, "{ not json");
    expect(readEffortSettings(good)).toEqual({});
    expect(readEffortSettings(path.join(tmp, "nope.json"))).toEqual({});
  });

  it("writeGlobalEffort updates effortLevel while preserving other keys", () => {
    const f = path.join(tmp, "settings.json");
    fs.writeFileSync(f, JSON.stringify({ effortLevel: "low", theme: "dark", nested: { a: 1 } }));
    expect(writeGlobalEffort("xhigh", f)).toBe(true);
    const written = JSON.parse(fs.readFileSync(f, "utf8"));
    expect(written).toEqual({ effortLevel: "xhigh", theme: "dark", nested: { a: 1 } });
    expect(readEffortSettings(f).level).toBe("xhigh");
  });

  it("writeGlobalEffort aborts (returns false, touches nothing) on a missing/broken/non-object file", () => {
    const missing = path.join(tmp, "nope-settings.json");
    expect(writeGlobalEffort("high", missing)).toBe(false);
    expect(fs.existsSync(missing)).toBe(false);

    const broken = path.join(tmp, "broken.json");
    fs.writeFileSync(broken, "{ not json");
    expect(writeGlobalEffort("high", broken)).toBe(false);
    expect(fs.readFileSync(broken, "utf8")).toBe("{ not json");

    const arr = path.join(tmp, "array.json");
    fs.writeFileSync(arr, "[1,2,3]");
    expect(writeGlobalEffort("high", arr)).toBe(false);
    expect(fs.readFileSync(arr, "utf8")).toBe("[1,2,3]");
  });

  it("writeGlobalEffort replaces the settings by a rename, keeping their mode and leaving no temp file", () => {
    const f = path.join(tmp, "settings.json");
    fs.writeFileSync(f, JSON.stringify({ effortLevel: "low", hooks: { Stop: [] } }));
    fs.chmodSync(f, 0o640);
    const inode = fs.statSync(f).ino;
    expect(writeGlobalEffort("max", f)).toBe(true);
    expect(JSON.parse(fs.readFileSync(f, "utf8"))).toEqual({ effortLevel: "max", hooks: { Stop: [] } });
    expect(fs.statSync(f).ino).not.toBe(inode); // a new file renamed over the old one, never rewritten in place
    expect(fs.statSync(f).mode & 0o777).toBe(0o640); // the user's mode, not forced to 0600
    expect(fs.readdirSync(tmp)).toEqual(["settings.json"]);
  });

  it("writeGlobalEffort keeps a symlinked settings file a symlink to the updated target", () => {
    const realDir = path.join(tmp, "dotfiles");
    const linkDir = path.join(tmp, "claude");
    fs.mkdirSync(realDir);
    fs.mkdirSync(linkDir);
    const target = path.join(realDir, "settings.json");
    const link = path.join(linkDir, "settings.json");
    fs.writeFileSync(target, JSON.stringify({ effortLevel: "low", model: "opus" }));
    fs.chmodSync(target, 0o600);
    fs.symlinkSync(target, link);
    const inode = fs.statSync(target).ino;
    expect(writeGlobalEffort("high", link)).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(target);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ effortLevel: "high", model: "opus" });
    expect(fs.statSync(target).ino).not.toBe(inode);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(realDir)).toEqual(["settings.json"]);
    expect(fs.readdirSync(linkDir)).toEqual(["settings.json"]);
  });

  it("a failing rename leaves the old settings byte-identical and removes the temp file", () => {
    const f = path.join(tmp, "settings.json");
    const before = Buffer.from(JSON.stringify({ effortLevel: "low", permissions: { deny: ["Bash(rm:*)"] } }, null, 4));
    fs.writeFileSync(f, before);
    const renames: string[][] = [];
    const failingRename = {
      rename: (from: string, to: string) => {
        renames.push([path.dirname(from), to]);
        throw new Error("EIO: rename failed");
      },
    };
    expect(writeGlobalEffort("max", f, failingRename)).toBe(false);
    expect(renames).toEqual([[fs.realpathSync(tmp), fs.realpathSync(f)]]); // the temp file sat next to the real target
    expect(fs.readFileSync(f).equals(before)).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual(["settings.json"]);
  });

  it("surfaces the transcript model and the injected global effort onto the view", () => {
    const p = writeTranscript("me.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 20) },
      { type: "assistant", message: { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", model: "claude-opus-4-8" }, timestamp: iso(NOW - 10) },
    ]);
    const map = new Map<string, HookStatus>([
      ["m", { session_id: "m", state: "idle", ts: NOW - 9, cwd: "/repo", transcript_path: p }],
    ]);
    const views = collectSessions({ now: NOW, hookStatuses: map, extraTranscripts: [], maxAgeSec: 24 * 3600, effortSettings: { level: "high" } });
    const v = views.find((x) => x.sessionId === "m");
    expect(v?.model).toBe("claude-opus-4-8");
    expect(v?.effort).toBe("high");
    expect(v?.tooltip).toContain("model: claude-opus-4-8");
    expect(v?.tooltip).toContain("effort: high");
  });

  it("prefers the per-session effort stamped on assistant lines over the global setting", () => {
    const p = writeTranscript("eff.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 30) },
      { type: "assistant", effort: "max", perTurnEffort: "max", message: { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", model: "claude-opus-5-5" }, timestamp: iso(NOW - 20) },
      // Locally injected notices carry no effort and must not clear the real one.
      { type: "assistant", perTurnEffort: "max", message: { content: [{ type: "text", text: "API Error" }], stop_reason: "end_turn", model: "<synthetic>" }, timestamp: iso(NOW - 10) },
    ]);
    const map = new Map<string, HookStatus>([
      ["e", { session_id: "e", state: "idle", ts: NOW - 9, cwd: "/repo", transcript_path: p }],
    ]);
    const views = collectSessions({ now: NOW, hookStatuses: map, extraTranscripts: [], maxAgeSec: 24 * 3600, effortSettings: { level: "medium" } });
    const v = views.find((x) => x.sessionId === "e");
    expect(v?.effort).toBe("max");
    expect(v?.tooltip).toContain("effort: max");
  });

  it("an env override beats each session's own effort, capped per model", () => {
    const user = { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 30) };
    const opus = writeTranscript("opus.jsonl", [
      user,
      { type: "assistant", effort: "medium", message: { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", model: "claude-opus-5-5" }, timestamp: iso(NOW - 20) },
    ]);
    const fable = writeTranscript("fable.jsonl", [
      user,
      { type: "assistant", message: { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", model: "claude-fable-5-1" }, timestamp: iso(NOW - 20) },
    ]);
    const map = new Map<string, HookStatus>([
      ["o", { session_id: "o", state: "idle", ts: NOW - 9, cwd: "/repo", transcript_path: opus }],
      ["f", { session_id: "f", state: "idle", ts: NOW - 9, cwd: "/repo", transcript_path: fable }],
    ]);
    const effortSettings = { env: "max", level: "medium", models: { "claude-fable-5-1": { maxEffortLevel: "xhigh" } } };
    const views = collectSessions({ now: NOW, hookStatuses: map, extraTranscripts: [], maxAgeSec: 24 * 3600, effortSettings });
    expect(views.find((x) => x.sessionId === "o")?.effort).toBe("max");
    expect(views.find((x) => x.sessionId === "f")?.effort).toBe("xhigh");
  });

  it("effectiveEffort follows Claude Code's order without an env override", () => {
    const s = { level: "medium", models: { "claude-fable-5-1": { effortLevel: "xhigh" } } };
    expect(effectiveEffort(s, "claude-opus-5-5", "high")).toBe("high"); // the session's own pick
    expect(effectiveEffort(s, "claude-fable-5-1[1m]", undefined)).toBe("xhigh"); // per-model setting
    expect(effectiveEffort(s, "claude-opus-5-5", undefined)).toBe("medium"); // top-level fallback
    expect(effectiveEffort({ ...s, env: "unset" }, "claude-opus-5-5", "max")).toBe("auto"); // no effort is sent
    expect(effectiveEffort({ cap: "high" }, "claude-opus-5-5", "max")).toBe("high"); // top-level cap
    expect(effectiveEffort({ env: "bogus", level: "low" }, undefined, undefined)).toBe("low"); // invalid env ignored
  });
});

describe("countBuckets", () => {
  it("counts by bucket", () => {
    const c = countBuckets([
      { bucket: "working" } as any,
      { bucket: "working" } as any,
      { bucket: "limited" } as any,
    ]);
    expect(c.working).toBe(2);
    expect(c.limited).toBe(1);
    expect(c.attention).toBe(0);
  });
});

// --- scanTokenUsage ---------------------------------------------------------

describe("scanTokenUsage", () => {
  function usageLine(sec: number, input: number, output: number, cacheWrite = 0, cacheRead = 0) {
    return {
      type: "assistant",
      message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead } },
      timestamp: iso(sec),
    };
  }

  it("sums 5h/7d windows excluding cache-read, and buckets hourly", () => {
    const p = writeTranscript("t.jsonl", [
      usageLine(NOW - 3600, 1000, 500, 200, 99999), // within 5h -> 1700 (cache_read ignored)
      usageLine(NOW - 3 * 86400, 2000, 1000, 0, 0), // within 7d, outside 5h -> 3000
    ]);
    const offsetsFile = path.join(tmp, "off.json");
    const bucketsFile = path.join(tmp, "buck.json");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(1700);
    expect(u.sevenDay).toBe(1700 + 3000);
    expect(u.hourly.length).toBe(48);
  });

  it("is incremental: appended lines are counted once, not double", () => {
    const p = writeTranscript("t2.jsonl", [usageLine(NOW - 1800, 1000, 0)]);
    const offsetsFile = path.join(tmp, "off2.json");
    const bucketsFile = path.join(tmp, "buck2.json");
    const u1 = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u1.fiveHour).toBe(1000);
    // append a new line and re-scan with the same state files
    fs.appendFileSync(p, JSON.stringify(usageLine(NOW - 600, 500, 0)) + "\n");
    const u2 = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u2.fiveHour).toBe(1500); // 1000 + 500, old line not recounted
  });

  it("tolerates corrupt/empty state files without throwing", () => {
    const p = writeTranscript("t3.jsonl", [usageLine(NOW - 1800, 1000, 0)]);
    const offsetsFile = path.join(tmp, "off3.json");
    const bucketsFile = path.join(tmp, "buck3.json");
    fs.writeFileSync(offsetsFile, "null"); // literal null
    fs.writeFileSync(bucketsFile, "not json {{{");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(1000);
  });

  it("keeps a byte-accurate offset across multi-byte UTF-8 content", () => {
    const turkish = "çalışıyor ğüşıöç ".repeat(5);
    const p = writeTranscript("t4.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: turkish }], usage: { input_tokens: 1000, output_tokens: 0 } }, timestamp: iso(NOW - 1800) },
    ]);
    const offsetsFile = path.join(tmp, "off4.json");
    const bucketsFile = path.join(tmp, "buck4.json");
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile }).fiveHour).toBe(1000);
    fs.appendFileSync(
      p,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: turkish }], usage: { input_tokens: 500, output_tokens: 0 } }, timestamp: iso(NOW - 600) }) + "\n",
    );
    // Correct byte offset -> only the new 500 is added (a char-based offset would drift and mis-count).
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile }).fiveHour).toBe(1500);
  });
});

// --- scanTokenUsage requestId dedup -----------------------------------------

describe("scanTokenUsage requestId dedup", () => {
  function reqLine(sec: number, requestId: string, input: number, output: number) {
    return {
      type: "assistant",
      requestId,
      message: { id: `msg_${requestId}`, content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: output } },
      timestamp: iso(sec),
    };
  }

  it("counts 3 consecutive content-block lines sharing a requestId only once", () => {
    const p = writeTranscript("dedup1.jsonl", [
      reqLine(NOW - 1800, "req-A", 1000, 0), // thinking block
      reqLine(NOW - 1800, "req-A", 1000, 0), // tool_use block, identical usage
      reqLine(NOW - 1800, "req-A", 1000, 500), // final text block, identical usage stamped by CC
    ]);
    const offsetsFile = path.join(tmp, "dedup-off1.json");
    const bucketsFile = path.join(tmp, "dedup-buck1.json");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    // Only the FIRST of the 3 duplicate lines is counted (turn total = 1000, not 3000+).
    expect(u.fiveHour).toBe(1000);
  });

  it("counts a new requestId as a separate turn", () => {
    const p = writeTranscript("dedup2.jsonl", [
      reqLine(NOW - 1800, "req-A", 1000, 0),
      reqLine(NOW - 1800, "req-A", 1000, 0),
      reqLine(NOW - 1700, "req-B", 500, 0),
      reqLine(NOW - 1700, "req-B", 500, 0),
    ]);
    const offsetsFile = path.join(tmp, "dedup-off2.json");
    const bucketsFile = path.join(tmp, "dedup-buck2.json");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(1000 + 500);
  });

  it("dedups across two incremental scans of the same file via the persisted offset state", () => {
    const p = writeTranscript("dedup3.jsonl", [reqLine(NOW - 1800, "req-A", 1000, 0)]);
    const offsetsFile = path.join(tmp, "dedup-off3.json");
    const bucketsFile = path.join(tmp, "dedup-buck3.json");
    const u1 = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u1.fiveHour).toBe(1000);
    // Append another line of the SAME turn (same requestId) — must not be recounted
    // even though it lands in a fresh incremental read of the file.
    fs.appendFileSync(p, JSON.stringify(reqLine(NOW - 1800, "req-A", 1000, 500)) + "\n");
    const u2 = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u2.fiveHour).toBe(1000);
    // A genuinely new turn IS counted.
    fs.appendFileSync(p, JSON.stringify(reqLine(NOW - 1700, "req-B", 300, 0)) + "\n");
    const u3 = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u3.fiveHour).toBe(1000 + 300);
    // The persisted lastReq survived the round-trip through disk.
    const offsets = JSON.parse(fs.readFileSync(offsetsFile, "utf8"));
    expect(offsets[p].lastReq).toBe("req-B");
  });

  it("never dedups lines without a requestId or message.id (undefined key)", () => {
    const untagged = (sec: number, input: number) => ({
      type: "assistant",
      message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: 0 } },
      timestamp: iso(sec),
    });
    const p = writeTranscript("dedup4.jsonl", [untagged(NOW - 1800, 500), untagged(NOW - 1799, 500)]);
    const offsetsFile = path.join(tmp, "dedup-off4.json");
    const bucketsFile = path.join(tmp, "dedup-buck4.json");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(1000); // both counted — no key means no dedup
  });
});

// --- readLimits / readLimitsHistory -----------------------------------------

describe("readLimits", () => {
  it("reads a limits snapshot and tolerates a missing file", () => {
    const f = path.join(tmp, "limits.json");
    fs.writeFileSync(f, JSON.stringify({ fh: 0.07, sd: 0.25, ts: NOW }));
    expect(readLimits(f)?.fh).toBe(0.07);
    expect(readLimits(path.join(tmp, "missing.json"))).toBeUndefined();
  });
  it("reads a bounded history tail", () => {
    const f = path.join(tmp, "hist.jsonl");
    const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ ts: NOW - i * 60, fh: i }));
    fs.writeFileSync(f, lines.join("\n") + "\n");
    expect(readLimitsHistory(5, f).length).toBe(5);
    expect(readLimitsHistory(240, path.join(tmp, "none.jsonl")).length).toBe(0);
  });
});

describe("hardening edge cases", () => {
  const toMap = (hooks: HookStatus[]) => {
    const m = new Map<string, HookStatus>();
    for (const h of hooks) m.set(h.session_id, h);
    return m;
  };
  const collect = (hooks: HookStatus[], extra: RecentTranscript[] = []) =>
    collectSessions({
      now: NOW,
      hookStatuses: toMap(hooks),
      extraTranscripts: extra,
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
    });

  it("parseTranscriptTail keeps the limit when a same-second non-error line follows a 429", () => {
    const p = writeTranscript("tie.jsonl", [
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50pm (Europe/Istanbul)" }] }, timestamp: iso(NOW - 10) },
      { type: "user", message: { content: [{ type: "text", text: "resume" }] }, timestamp: iso(NOW - 10) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.convKind).toBe("api_error");
    expect(tx.limit?.kind).toBe("session");
  });

  it("collectSessions: resumed-after-limit is working; non-429 api error is attention", () => {
    const resumed = writeTranscript("r.jsonl", [
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50pm (Europe/Istanbul)" }] }, timestamp: iso(NOW - 60) },
      { type: "user", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "resume" }] }, timestamp: iso(NOW - 5) },
      { type: "assistant", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" }, timestamp: iso(NOW - 2) },
    ]);
    const apiErr = writeTranscript("ae.jsonl", [
      { type: "user", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 30) },
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 529, message: { content: [{ type: "text", text: "529 Overloaded" }] }, timestamp: iso(NOW - 10) },
    ]);
    const views = collect([
      { session_id: "r", state: "working", ts: NOW - 2, cwd: "/repo", transcript_path: resumed },
      { session_id: "ae", state: "working", ts: NOW - 31, cwd: "/repo", transcript_path: apiErr },
    ]);
    expect(views.find((v) => v.sessionId === "r")?.bucket).toBe("working");
    const ae = views.find((v) => v.sessionId === "ae");
    expect(ae?.bucket).toBe("attention");
    expect(ae?.sub).toBe("API error");
  });

  it("collectSessions: title falls back to last-prompt when no ai-title", () => {
    const p = writeTranscript("nt.jsonl", [
      { type: "user", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "hi" }] }, timestamp: iso(NOW - 5) },
      { type: "last-prompt", lastPrompt: "do the thing" },
    ]);
    const views = collect([{ session_id: "nt", state: "idle", ts: NOW - 4, cwd: "/repo", transcript_path: p }]);
    expect(views.find((v) => v.sessionId === "nt")?.title).toBe("do the thing");
  });

  it("scanTokenUsage keeps the first line when backfill lands on a boundary (vs mid-line)", () => {
    const usage = (sec: number, inp: number) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: inp, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }, timestamp: iso(sec) });
    const filler = JSON.stringify({ type: "system", x: "f", timestamp: iso(NOW - 3600) });
    const l1 = usage(NOW - 1800, 1000);
    const l2 = usage(NOW - 600, 2000);
    const content = filler + "\n" + l1 + "\n" + l2 + "\n";
    const p = path.join(tmp, "bound.jsonl");
    fs.writeFileSync(p, content);
    const size = Buffer.byteLength(content, "utf8");
    const boundaryStart = Buffer.byteLength(filler + "\n", "utf8");
    const onBoundary = scanTokenUsage([{ path: p }], NOW, {
      offsetsFile: path.join(tmp, "o1.json"),
      bucketsFile: path.join(tmp, "b1.json"),
      backfillCap: size - boundaryStart,
    });
    expect(onBoundary.fiveHour).toBe(3000); // l1 kept (boundary) + l2
    const midLine = scanTokenUsage([{ path: p }], NOW, {
      offsetsFile: path.join(tmp, "o2.json"),
      bucketsFile: path.join(tmp, "b2.json"),
      backfillCap: size - (boundaryStart + 10),
    });
    expect(midLine.fiveHour).toBe(2000); // l1 partial dropped, only l2
  });
});

describe("resolve / collectSessions branch coverage", () => {
  const toMap = (hooks: HookStatus[]) => {
    const m = new Map<string, HookStatus>();
    for (const h of hooks) m.set(h.session_id, h);
    return m;
  };
  const collect = (hooks: HookStatus[], opts: Partial<Parameters<typeof collectSessions>[0]> = {}) =>
    collectSessions({ now: NOW, hookStatuses: toMap(hooks), extraTranscripts: [], maxAgeSec: 24 * 3600, hideEndedOlderThanSec: 24 * 3600, ...opts });
  const backdated = (name: string, lines: unknown[], sec: number) => {
    const p = writeTranscript(name, lines);
    fs.utimesSync(p, sec, sec);
    return p;
  };

  it("marks a long-silent working session as stalled, but not while one of its tools runs", () => {
    const uses = (id: string, sec: number, ...tools: string[]) =>
      tools.map((t) => ({ type: "assistant", entrypoint: "claude-vscode", message: { id, content: [{ type: "tool_use", id: t, name: "Bash", input: {} }], stop_reason: "tool_use" }, timestamp: iso(sec) }));
    const result = (tool: string, sec: number) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: tool, content: "ok" }] }, timestamp: iso(sec) });
    const row = (name: string, sec: number, lines: unknown[]) => {
      const p = backdated(`${name}.jsonl`, lines, sec);
      const v = collect([{ session_id: name, state: "working", ts: sec, cwd: "/repo", transcript_path: p }]).find((x) => x.sessionId === name);
      return [v?.bucket, v?.sub, v?.stale];
    };
    const stalled = ["working", "working (stalled?)", true];
    const running = ["working", "working", false];
    expect(row("answered", NOW - 300, [...uses("m1", NOW - 310, "a"), result("a", NOW - 300)])).toEqual(stalled);
    expect(row("open", NOW - 300, uses("m1", NOW - 300, "a"))).toEqual(running);
    expect(row("parallel", NOW - 300, [...uses("m1", NOW - 310, "a", "b"), result("b", NOW - 300)])).toEqual(running); // a still runs
    expect(row("killed", NOW - 300, [...uses("m1", NOW - 900, "a"), ...uses("m2", NOW - 310, "b"), result("b", NOW - 300)])).toEqual(stalled); // a never got a result
    expect(row("hung", NOW - 700, uses("m1", NOW - 700, "a"))).toEqual(stalled); // longer than a command may run
  });

  it("hides ended sessions by default, shows them only with showEnded, and respects the cutoff", () => {
    const fresh = writeTranscript("enf.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "bye" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 5) },
    ]);
    const hook = [{ session_id: "enf", state: "ended", ts: NOW - 5, cwd: "/repo", transcript_path: fresh }];
    expect(collect(hook).find((x) => x.sessionId === "enf")).toBeUndefined(); // default: hidden
    expect(collect(hook, { showEnded: true }).find((x) => x.sessionId === "enf")?.bucket).toBe("ended"); // shown
    const old = backdated("eno.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "bye" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 3600) },
    ], NOW - 3600);
    expect(
      collect([{ session_id: "eno", state: "ended", ts: NOW - 3600, cwd: "/repo", transcript_path: old }], { showEnded: true, hideEndedOlderThanSec: 60 }).find((x) => x.sessionId === "eno"),
    ).toBeUndefined(); // showEnded but past cutoff
  });

  it("derives working from assistant-without-stop-reason and from a trailing user prompt", () => {
    const ao = writeTranscript("ao.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "thinking" }] }, timestamp: iso(NOW - 3) },
    ]);
    const ut = writeTranscript("ut.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 10) },
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "next" }] }, timestamp: iso(NOW - 2) },
    ]);
    const views = collect([
      { session_id: "ao", state: "unknownstate", ts: 0, cwd: "/repo", transcript_path: ao },
      { session_id: "ut", state: "unknownstate", ts: 0, cwd: "/repo", transcript_path: ut },
    ]);
    expect(views.find((x) => x.sessionId === "ao")?.bucket).toBe("working");
    expect(views.find((x) => x.sessionId === "ut")?.bucket).toBe("working");
  });

  it("applies workspaceCwd and allowedEntrypoints=[] (allow all)", () => {
    const repo = writeTranscript("wc1.jsonl", [{ type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 3) }]);
    const other = writeTranscript("wc2.jsonl", [{ type: "user", entrypoint: "claude-vscode", cwd: "/other", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 3) }]);
    const sdk = writeTranscript("wc3.jsonl", [{ type: "user", entrypoint: "sdk-py", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 3) }]);
    const ws = collect(
      [
        { session_id: "wc1", state: "working", ts: NOW - 3, cwd: "/repo", transcript_path: repo },
        { session_id: "wc2", state: "working", ts: NOW - 3, cwd: "/other", transcript_path: other },
      ],
      { workspaceCwd: "/repo" },
    );
    expect(ws.find((x) => x.sessionId === "wc1")).toBeDefined();
    expect(ws.find((x) => x.sessionId === "wc2")).toBeUndefined();
    const all = collect([{ session_id: "wc3", state: "working", ts: NOW - 3, cwd: "/repo", transcript_path: sdk }], { allowedEntrypoints: [] });
    expect(all.find((x) => x.sessionId === "wc3")).toBeDefined();
  });

  it("excludes a session with no recent activity (maxAge)", () => {
    const old = backdated("max.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 7200) },
    ], NOW - 7200);
    expect(collect([{ session_id: "mx", state: "idle", ts: NOW - 7200, cwd: "/repo", transcript_path: old }], { maxAgeSec: 3600 }).find((x) => x.sessionId === "mx")).toBeUndefined();
  });

  it("a session this window resumed in a terminal takes that terminal's pid when its hook record has none", () => {
    const p = writeTranscript("rs.jsonl", [
      { type: "assistant", entrypoint: "cli", cwd: "/repo", message: { content: [{ type: "text", text: "bye" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 60) },
    ]);
    const ended: HookStatus = { session_id: "rs", state: "ended", ts: NOW - 50, cwd: "/repo", transcript_path: p };
    const resumePids = new Map([["rs", 4242]]);
    expect(collect([ended]).find((x) => x.sessionId === "rs")).toBeUndefined(); // ended: hidden by default
    const v = collect([ended], { resumePids }).find((x) => x.sessionId === "rs");
    expect(v).toMatchObject({ bucket: "attention", sub: "your turn", pid: 4242 });
    expect(v?.capabilities.kill).toBe(true);
    // A pid of the hook's own wins over the terminal's.
    expect(collect([{ ...ended, state: "idle", pid: 777 }], { resumePids, pidAlive: () => true }).find((x) => x.sessionId === "rs")?.pid).toBe(777);
  });

  it("an ended session whose Claude Code tab is still open (a window reload) shows as your turn", () => {
    const p = writeTranscript("rl.jsonl", [
      { type: "ai-title", aiTitle: "GetFund v8 ana sayfa", timestamp: iso(NOW - 90) },
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "bitti" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 80) },
    ]);
    const ended: HookStatus = { session_id: "rl", state: "ended", ts: NOW - 60, cwd: "/repo", transcript_path: p };
    const tabOpen = (labels: string[]) => labels.includes("GetFund v8 ana sayfa");
    expect(collect([ended]).find((x) => x.sessionId === "rl")).toBeUndefined(); // no tab check: hidden as before
    expect(collect([ended], { hasOpenTab: () => false }).find((x) => x.sessionId === "rl")).toBeUndefined(); // tab closed
    const v = collect([ended], { hasOpenTab: tabOpen }).find((x) => x.sessionId === "rl");
    expect(v).toMatchObject({ bucket: "attention", sub: "your turn", title: "GetFund v8 ana sayfa" });
    expect(v?.pid).toBeUndefined(); // no process until the tab is shown
  });

  it("an ended session whose tab another window has is open for the shared list, with this window's own row beside it", () => {
    const p = writeTranscript("ew.jsonl", [
      { type: "ai-title", aiTitle: "Checkout form", timestamp: iso(NOW - 90) },
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 80) },
    ]);
    const ended: HookStatus = { session_id: "ew", state: "ended", ts: NOW - 60, cwd: "/repo", transcript_path: p };
    const row = (hook: HookStatus, opts: object) => collect([hook], { openElsewhere: new Set(["ew"]), ...opts }).find((x) => x.sessionId === "ew");
    expect(row(ended, {})).toMatchObject({ bucket: "attention", sub: "your turn", here: null });
    expect(row(ended, { showEnded: true })).toMatchObject({ bucket: "attention", here: { bucket: "ended" } });
    expect(row(ended, { showEnded: true, hideEndedOlderThanSec: 10 })).toMatchObject({ bucket: "attention", here: null });
    expect(row(ended, { hasOpenTab: () => true })?.here).toBeUndefined(); // its tab is here too: this window's own row
    expect(row({ ...ended, state: "idle" }, {})?.here).toBeUndefined(); // it runs: every window sees that by itself
    expect(row({ ...ended, reason: "clear" }, {})).toBeUndefined();
  });

  describe("a session whose process was killed, so that no SessionEnd was written", () => {
    const line = (stop: "end_turn" | "tool_use") => ({
      type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", timestamp: iso(NOW - 80),
      message: { content: [stop === "end_turn" ? { type: "text", text: "done" } : { type: "tool_use", id: "t1", name: "Bash", input: {} }], stop_reason: stop },
    });
    const limit = { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", isApiErrorMessage: true, timestamp: iso(NOW - 80), message: { content: [{ type: "text", text: "You've hit your session limit · resets 6:20am (Europe/Istanbul)" }] } };
    const row = (last: object, opts: object, over: Partial<HookStatus> = {}) => {
      const p = writeTranscript("kl.jsonl", [last]);
      const hook = { session_id: "kl", state: "working", event: "UserPromptSubmit", ts: NOW - 300, pid: 777, cwd: "/repo", transcript_path: p, ...over } as HookStatus;
      return collect([hook], { pidAlive: () => false, ...opts }).find((x) => x.sessionId === "kl");
    };

    it("is closed once no window has its tab, whatever its record says", () => {
      for (const last of [line("end_turn"), line("tool_use"), limit])
        for (const state of ["working", "idle", "waiting"]) expect(row(last, { hasOpenTab: () => false }, { state })).toBeUndefined();
      expect(row(line("tool_use"), { pidAlive: () => true })).toMatchObject({ bucket: "working", pid: 777 });
      expect(row(line("tool_use"), { pidAlive: () => undefined })).toMatchObject({ bucket: "working" }); // not known: as before
    });

    it("waits under its open tab, without the pid another process may get", () => {
      const cut = row(line("tool_use"), { hasOpenTab: () => true });
      expect(cut).toMatchObject({ bucket: "attention", sub: "interrupted" });
      expect(cut?.pid).toBeUndefined();
      expect(row(line("end_turn"), { hasOpenTab: () => true })).toMatchObject({ bucket: "attention", sub: "your turn" });
      expect(row(line("end_turn"), { openElsewhere: new Set(["kl"]) })).toMatchObject({ sub: "your turn", here: null });
    });

    it("is closed too when it ran without the hooks, by Claude Code's own record of its processes", () => {
      const p = writeTranscript("nh.jsonl", [line("tool_use")]);
      const bare = (opts: object) => collect([], { extraTranscripts: [{ sessionId: "nh", path: p, mtimeMs: (NOW - 80) * 1000 }], ...opts }).find((x) => x.sessionId === "nh");
      expect(bare({ running: () => new Set(["other"]) })).toBeUndefined();
      expect(bare({ running: () => new Set(["other"]), hasOpenTab: () => true })).toMatchObject({ sub: "interrupted" });
      expect(bare({ running: () => new Set(["nh"]) })).toMatchObject({ bucket: "working" });
      expect(bare({ running: () => undefined })).toMatchObject({ bucket: "working" }); // no such records: as before
      expect(bare({ running: () => new Set(), resumePids: new Map([["nh", 4242]]), pidAlive: () => true })).toMatchObject({ bucket: "working" });
    });

    it("is closed too when its record knows no process: it ended before the session started again without the hooks, or has no pid", () => {
      const pidAlive = (pid?: number) => (pid === undefined ? undefined : false);
      const ended = { state: "ended", event: "SessionEnd", reason: "clear", pid: undefined } as const; // 220 s before the last line
      const noPid = { state: "idle", event: "Stop", pid: undefined } as const; // `ps` was too slow for the hook
      for (const over of [ended, noPid]) {
        const of = (opts: object) => row(line("end_turn"), { pidAlive, running: () => new Set(["other"]), ...opts }, over);
        expect(of({})).toBeUndefined();
        expect(of({ hasOpenTab: () => true })).toMatchObject({ bucket: "attention", sub: "your turn" });
        expect(of({ running: () => new Set(["kl"]) })).toMatchObject({ bucket: "attention", sub: "your turn" }); // it runs
        expect(of({ running: () => undefined })).toMatchObject({ bucket: "attention" }); // not known: as before
      }
      const running = vi.fn(() => new Set<string>());
      expect(row(line("end_turn"), { pidAlive, running }, { ...ended, ts: NOW - 78 })).toBeUndefined();
      expect(running).not.toHaveBeenCalled(); // an ordinary end asks for no records
    });

    it("runs on in the terminal this window resumed it in", () => {
      const pidAlive = (pid?: number) => pid === 4242;
      expect(row(line("tool_use"), { pidAlive, resumePids: new Map([["kl", 4242]]) })).toMatchObject({ bucket: "working" });
    });
  });

  it("asks for the tabs of running sessions first, then for closed ones from the newest on", () => {
    const hook = (sid: string, age: number, over: Partial<HookStatus>): HookStatus => ({
      session_id: sid, state: "ended", event: "SessionEnd", ts: NOW - 5, cwd: "/repo", ...over,
      transcript_path: writeTranscript(`${sid}.jsonl`, [
        { type: "ai-title", aiTitle: "Nightly check", timestamp: iso(NOW - age) },
        { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - age) },
      ]),
    });
    const asked: string[] = [];
    collect([hook("old", 900, {}), hook("new", 100, {}), hook("run", 500, { state: "working", event: "UserPromptSubmit", pid: 1 })], {
      pidAlive: () => true,
      runs: (labels: string[]) => void asked.push(`runs ${labels[0]}`),
      hasOpenTab: (_: string[], sid: string) => (asked.push(sid), false),
    });
    expect(asked).toEqual(["runs Nightly check", "new", "old"]);
  });

  it("a process that only ended or started again is no activity; a prompt and a compact are", () => {
    const p = writeTranscript("ac.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 3000) },
    ]);
    const age = (over: Partial<HookStatus>, opts: object = {}) => {
      const hook = { session_id: "ac", state: "idle", ts: NOW - 5, cwd: "/repo", transcript_path: p, ...over } as HookStatus;
      const v = collect([hook], opts).find((x) => x.sessionId === "ac");
      return v && NOW - v.lastActivityMs / 1000;
    };
    expect(age({ event: "SessionStart", source: "resume" })).toBe(3000);
    expect(age({ event: "SessionStart", source: "startup" })).toBe(3000);
    expect(age({ state: "ended", event: "SessionEnd" }, { hasOpenTab: () => true })).toBe(3000);
    expect(age({ event: "SessionStart", source: "compact" })).toBe(5);
    expect(age({ event: "Stop" })).toBe(5);
    expect(age({ state: "ended", event: "SessionEnd" }, { showEnded: true })).toBe(5); // closed: since when
    expect(age({ event: "SessionStart", source: "startup", transcript_path: writeTranscript("ac0.jsonl", [{ type: "mode" }]) })).toBe(5); // nothing written yet
  });

  describe("a session whose process went away in the middle of a turn", () => {
    const use = (dt: number, name = "Bash") => ({ type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", timestamp: iso(NOW + dt), message: { content: [{ type: "tool_use", id: "t1", name, input: {} }], stop_reason: "tool_use" } });
    const result = (dt: number) => ({ type: "user", timestamp: iso(NOW + dt), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    const said = (dt: number, content: string, over: object = {}) => ({ type: "user", timestamp: iso(NOW + dt), message: { content }, ...over });
    const done = (dt: number) => ({ type: "assistant", entrypoint: "claude-vscode", timestamp: iso(NOW + dt), message: { content: [{ type: "text", text: "body\n✅ all done" }], stop_reason: "end_turn" } });
    const noResponse = { type: "assistant", timestamp: iso(NOW - 20), message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }], stop_reason: "stop_sequence" } };
    const stopped = said(-61, "[Request interrupted by user for tool use]", { interruptedByShutdown: true });
    const reload: Partial<HookStatus> = { state: "ended", event: "SessionEnd", reason: "other", ts: NOW - 60 };
    const reopened: Partial<HookStatus> = { state: "idle", event: "SessionStart", source: "resume", ts: NOW - 30 };
    let n = 0;
    const row = (hook: Partial<HookStatus>, lines: object[]) => {
      const sid = `cut${n++}`;
      const status = { session_id: sid, cwd: "/repo", transcript_path: writeTranscript(`${sid}.jsonl`, lines), ...hook } as HookStatus;
      return collect([status], { hasOpenTab: () => true, closingMarkers: true }).find((x) => x.sessionId === sid);
    };

    it.each<[string, Partial<HookStatus>, object[]]>([
      ["a tool was running", reload, [use(-70)]],
      ["a tool had just answered", reload, [use(-75), result(-70)]],
      ["its last line is stamped just after the end hook", reload, [use(-57)]],
      ["a prompt had no answer yet", reload, [done(-90), said(-70, "go on")]],
      ["the tab is open again and Claude Code wrote its no-response line", reopened, [use(-75), result(-70), noResponse]],
      ["that line is the newest signal", { ...reopened, ts: NOW - 40 }, [use(-75), result(-70), noResponse]],
      ["a background task's end was only recorded", reopened, [use(-75), result(-70), said(-20, "<task-notification>x</task-notification>", { queueTranscriptOnly: true })]],
    ])("is interrupted, not your turn: %s", (_name, hook, lines) => {
      const v = row(hook, lines);
      expect(v).toMatchObject({ bucket: "attention", sub: "interrupted" });
      expect(v?.tooltip).toContain("in the middle of a turn");
    });

    it.each<[string, Partial<HookStatus>, object[]]>([
      ["the turn was finished", reload, [use(-80), result(-75), done(-70)]],
      ["a question was open", reload, [use(-70, "AskUserQuestion")]],
      ["the reload closed an open question", reload, [use(-70, "AskUserQuestion"), result(-61), stopped]],
      ["the user had stopped the turn", reopened, [use(-70), result(-61), stopped, noResponse]],
      ["only a local command followed the finished turn", reload, [done(-80), said(-70, "<command-name>/model</command-name>")]],
      ["the Stop hook ran before the final answer reached the transcript", { state: "idle", event: "Stop", ts: NOW - 60 }, [use(-75), result(-70)]],
    ])("is your turn when %s", (_name, hook, lines) => {
      expect(row(hook, lines)).toMatchObject({ bucket: "attention", sub: "your turn" });
    });

    it.each<[string, Partial<HookStatus>, object[]]>([
      ["while the model answered", { state: "working", event: "PostToolUse", ts: NOW - 302 }, [use(-303), result(-302), said(-300, "[Request interrupted by user]")]],
      ["while a tool ran", { state: "working", event: "PreToolUse", ts: NOW - 310 }, [use(-310), said(-300, "[Request interrupted by user for tool use]")]],
    ])("is your turn after Esc %s: no hook tells of it, the process runs on", (_name, hook, lines) => {
      expect(row({ pid: process.pid, ...hook }, lines)).toMatchObject({ bucket: "attention", sub: "your turn" });
      expect(row({ pid: process.pid, ...hook }, [...lines, said(-290, "go on")])).toMatchObject({ bucket: "working" });
    });

    it("keeps the closing line of a finished turn when a notification is only recorded after it", () => {
      const v = row(reopened, [done(-70), said(-20, "<task-notification>x</task-notification>", { queueTranscriptOnly: true })]);
      expect(v).toMatchObject({ bucket: "attention", sub: "your turn", closing: { kind: "done" } });
    });

    it("a local command after a finished turn starts no turn and keeps the closing line", () => {
      const stop: Partial<HookStatus> = { state: "idle", event: "Stop", ts: NOW - 79 };
      const caveat = said(-70, "<local-command-caveat>The command below was run directly</local-command-caveat>", { isMeta: true });
      for (const echo of ["<command-name>/model</command-name>", "<bash-input>ls</bash-input>"])
        expect(row(stop, [done(-80), caveat, said(-70, echo)])).toMatchObject({ bucket: "attention", sub: "your turn", closing: { kind: "done" } });
      expect(row(stop, [done(-80), said(-70, "go on")])).toMatchObject({ bucket: "working" });
      expect(row({ state: "working", event: "UserPromptSubmit", ts: NOW - 90 }, [use(-75), said(-70, "<command-name>/model</command-name>")])).toMatchObject({ bucket: "working" });
    });

    it("a notification Claude Code only records starts no turn, although the prompt hook ran for it", () => {
      const limit = { type: "assistant", entrypoint: "claude-vscode", isApiErrorMessage: true, apiErrorStatus: 429, timestamp: iso(NOW - 300), message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 5:20am (Europe/Istanbul)" }], stop_reason: "stop_sequence" } };
      const note = (over: object = { queueTranscriptOnly: true }) => said(-200, "<task-notification>x</task-notification>", over);
      const prompt = (ts: number): Partial<HookStatus> => ({ state: "working", event: "UserPromptSubmit", ts });
      expect(row(prompt(NOW - 199.9), [limit, note()])).toMatchObject({ bucket: "limited" });
      expect(row(prompt(NOW - 199.9), [done(-300), note()])).toMatchObject({ bucket: "attention", sub: "your turn", closing: { kind: "done" } });
      expect(row(prompt(NOW - 199.9), [limit, note({})])).toMatchObject({ bucket: "working" }); // a turn started on it
      expect(row(prompt(NOW - 60), [limit, note()])).toMatchObject({ bucket: "working" }); // a later prompt
      expect(row(prompt(NOW - 199.9), [limit, note(), use(-190)])).toMatchObject({ bucket: "working" });
    });

    it("knows that what a ⏳ session waited for ended with its process, also when that started again", () => {
      const waits = (dt: number) => ({ ...done(dt), message: { content: [{ type: "text", text: "body\n⏳ Kapatma: CI" }], stop_reason: "end_turn" } });
      for (const hook of [reload, reopened]) {
        const before = { ...hook, ts: NOW - 121 };
        expect(row(before, [waits(-300)])).toMatchObject({ closing: { kind: "pending" }, waitLost: true });
        expect(row(before, [done(-300)])?.waitLost).toBeUndefined();
        const now = row(hook, [waits(-300)]);
        expect(now?.closing?.kind).toBe("pending");
        expect(now?.waitLost).toBeUndefined(); // the daemon has not looked at it yet
      }
      expect(row({ state: "idle", event: "Stop", ts: NOW - 69 }, [waits(-70)])?.waitLost).toBeUndefined();
      expect(row({ ...reopened, ts: NOW - 200 }, [waits(-150)])?.waitLost).toBeUndefined(); // a turn of the new process
    });

    it("an auto-compact inside a turn keeps it working; one after a finished turn is your turn", () => {
      const compact: Partial<HookStatus> = { state: "idle", event: "SessionStart", source: "compact", ts: NOW - 10 };
      const summary = said(-12, "This session is being continued from a previous conversation", { isCompactSummary: true });
      expect(row(compact, [use(-75), result(-70), summary])).toMatchObject({ bucket: "working", sub: "working" });
      expect(row(compact, [done(-70), summary])).toMatchObject({ bucket: "attention", sub: "your turn" });
    });
  });

  it("a session ended by /clear stays ended while its tab is open (the tab runs a new session id)", () => {
    const p = writeTranscript("rc.jsonl", [
      { type: "custom-title", customTitle: "LAUNCHSPACE s13 - tek girdi", timestamp: iso(NOW - 90) },
      { type: "assistant", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "body\n⏳ Kapatma: deploy · bitiş ~00:53" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 80) },
    ]);
    const ended: HookStatus = { session_id: "rc", state: "ended", event: "SessionEnd", reason: "clear", ts: NOW - 60, cwd: "/repo", transcript_path: p };
    const tabOpen = (labels: string[]) => labels.includes("LAUNCHSPACE s13 - tek girdi");
    expect(collect([ended], { hasOpenTab: tabOpen, closingMarkers: true }).find((x) => x.sessionId === "rc")).toBeUndefined();
    const shown = collect([ended], { hasOpenTab: tabOpen, closingMarkers: true, showEnded: true }).find((x) => x.sessionId === "rc");
    expect(shown).toMatchObject({ bucket: "ended" });
    expect(shown?.closingTiming).toBeUndefined();
    // Any other end reason (a window reload) is still the user's turn while the tab is open.
    expect(collect([{ ...ended, reason: "other" }], { hasOpenTab: tabOpen }).find((x) => x.sessionId === "rc")).toMatchObject({ bucket: "attention" });
  });
});

describe("parseClosingStatus", () => {
  it("parses the three canonical closing lines", () => {
    expect(parseClosingStatus("body\n\n✅ Bu sohbetteki işler tamamlandı, kapatabilirsin.")).toEqual({
      kind: "done",
      text: "Bu sohbetteki işler tamamlandı, kapatabilirsin.",
    });
    expect(parseClosingStatus("body\n⏳ Kapatma: CI   bitince  (~10 dk)")).toEqual({ kind: "pending", text: "Kapatma: CI bitince (~10 dk)" });
    expect(parseClosingStatus("🟡 Senden bekliyor: deploy onayı")).toEqual({ kind: "blocked", text: "Senden bekliyor: deploy onayı" });
  });

  it("accepts markdown emphasis and a trailing whitespace-only or plain line", () => {
    expect(parseClosingStatus("body\n**✅ Bu sohbetteki işler tamamlandı, kapatabilirsin.**")).toEqual({
      kind: "done",
      text: "Bu sohbetteki işler tamamlandı, kapatabilirsin.",
    });
    expect(parseClosingStatus("body\n⏳ Kapatma: deploy bekleniyor\n   \n")?.kind).toBe("pending");
    expect(parseClosingStatus("body\n🟡 Senden bekliyor: onay\nfootnote")?.kind).toBe("blocked");
  });

  it("ignores a marker mid-message and empty text", () => {
    expect(parseClosingStatus("Tests ✅ all green\nmore detail\nplain last line")).toBeUndefined();
    expect(parseClosingStatus("")).toBeUndefined();
  });
});

describe("closing status line from transcripts", () => {
  const closingLines = (id: string) => [
    { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "ship it" }] }, timestamp: iso(NOW - 40) },
    { type: "assistant", message: { id, content: [{ type: "thinking", thinking: "plan" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 31) },
    { type: "assistant", message: { id, content: [{ type: "text", text: "Pushed.\n\n⏳ Kapatma: deploy bekleniyor" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 30) },
  ];
  const collect = (hooks: HookStatus[], closingMarkers?: boolean) =>
    collectSessions({
      now: NOW,
      hookStatuses: new Map(hooks.map((h) => [h.session_id, h])),
      extraTranscripts: [],
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
      closingMarkers,
    });

  it("reads the marker from the end_turn text line and clears it on a newer user line", () => {
    const p = writeTranscript("cl.jsonl", closingLines("msg_1"));
    expect(parseTranscriptTail(p).closing).toEqual({ kind: "pending", text: "Kapatma: deploy bekleniyor" });
    fs.appendFileSync(p, JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "next" }] }, timestamp: iso(NOW - 5) }) + "\n");
    expect(parseTranscriptTail(p).closing).toBeUndefined();
  });

  it("closingMarkers on: surfaces closing only on a your-turn session", () => {
    const idle = writeTranscript("ci.jsonl", closingLines("msg_2"));
    const busy = writeTranscript("cw.jsonl", closingLines("msg_3"));
    const views = collect([
      { session_id: "ci", state: "idle", ts: NOW - 35, cwd: "/repo", transcript_path: idle },
      { session_id: "cw", state: "working", ts: NOW - 10, cwd: "/repo", transcript_path: busy },
    ], true);
    const ci = views.find((x) => x.sessionId === "ci");
    expect(ci?.sub).toBe("your turn");
    expect(ci?.closing?.kind).toBe("pending");
    expect(ci?.tooltip).toContain("closing: ⏳");
    const cw = views.find((x) => x.sessionId === "cw");
    expect(cw?.bucket).toBe("working");
    expect(cw?.closing).toBeUndefined();
  });

  it("closingMarkers off (the default): a your-turn session carries no closing status and no tooltip line", () => {
    const p = writeTranscript("co.jsonl", closingLines("msg_4"));
    const hook: HookStatus = { session_id: "co", state: "idle", ts: NOW - 35, cwd: "/repo", transcript_path: p };
    for (const views of [collect([hook]), collect([hook], false)]) {
      const co = views.find((x) => x.sessionId === "co");
      expect(co?.sub).toBe("your turn");
      expect(co?.closing).toBeUndefined();
      expect(co?.tooltip).toContain("status: your turn");
      expect(co?.tooltip).not.toContain("closing:");
    }
  });

  it("an ordinary reply ending in a ✅ line reads as done only with closingMarkers on", () => {
    const p = writeTranscript("cg.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "run the tests" }] }, timestamp: iso(NOW - 40) },
      { type: "assistant", message: { id: "msg_5", content: [{ type: "text", text: "Ran the suite.\n\n✅ All tests pass" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 30) },
    ]);
    const hook: HookStatus = { session_id: "cg", state: "idle", ts: NOW - 35, cwd: "/repo", transcript_path: p };
    expect(collect([hook]).find((x) => x.sessionId === "cg")?.closing).toBeUndefined();
    expect(collect([hook], true).find((x) => x.sessionId === "cg")?.closing).toEqual({ kind: "done", text: "All tests pass" });
  });

  // A ⏳ reply written 30 s before NOW; its finish time is named in local time, like the house rule's line.
  const hhmm = (sec: number) => {
    const d = new Date(sec * 1000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const pendingSession = (sid: string, line: string): HookStatus => {
    const p = writeTranscript(`${sid}.jsonl`, [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "ship it" }] }, timestamp: iso(NOW - 40) },
      { type: "assistant", message: { id: `m_${sid}`, content: [{ type: "text", text: `Pushed.\n\n⏳ ${line}` }], stop_reason: "end_turn" }, timestamp: iso(NOW - 30) },
    ]);
    return { session_id: sid, state: "idle", ts: NOW - 29, cwd: "/repo", transcript_path: p };
  };
  const collectAt = (now: number, hook: HookStatus, closingMarkers?: boolean) =>
    collectSessions({
      now,
      hookStatuses: new Map([[hook.session_id, hook]]),
      extraTranscripts: [],
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
      closingMarkers,
    }).find((x) => x.sessionId === hook.session_id)!;

  it("closingMarkers on: a ⏳ row with a finish time is in background until 5 min past it, then your turn and flagged", () => {
    const due = NOW + 3600;
    const hook = pendingSession("cb", `Kapatma: CI ve deploy · bitiş ~${hhmm(due)}`);
    const onTime = collectAt(NOW, hook, true);
    expect(onTime.closingTiming).toEqual({ dueMs: due * 1000, overdue: false });
    expect(groupOf(onTime)).toBe("background");
    expect(onTime.tooltip).toContain(`finish: ~${hhmm(due)}`);
    expect(groupOf(collectAt(due + 300, hook, true))).toBe("background");
    const late = collectAt(due + 301, hook, true);
    expect(late.closingTiming).toEqual({ dueMs: due * 1000, overdue: true });
    expect(groupOf(late)).toBe("done");
    expect(late.tooltip).toContain(`past its finish time (~${hhmm(due)}); may be stuck`);
  });

  it("closingMarkers on: a ⏳ row without a finish time returns to your turn after 90 min idle", () => {
    const hook = pendingSession("cn", "Kapatma: CI bitince (~10 dk)");
    expect(groupOf(collectAt(NOW, hook, true))).toBe("background");
    const late = collectAt(NOW - 30 + 90 * 60, hook, true);
    expect(late.closingTiming).toEqual({ dueMs: null, overdue: true });
    expect(groupOf(late)).toBe("done");
    expect(late.tooltip).toContain("no finish time and idle 90+ min; may be stuck");
  });

  it("closingMarkers off: a ⏳ row stays in your turn with no timing", () => {
    const hook = pendingSession("cf", `Kapatma: CI · bitiş ~${hhmm(NOW + 3600)}`);
    const v = collectAt(NOW, hook);
    expect(v.closingTiming).toBeUndefined();
    expect(groupOf(v)).toBe("done");
    expect(v.tooltip).not.toContain("finish:");
  });
});

describe("classifyConvLine / extractText / parseResetToEpoch extras", () => {
  it("reads api-error text from a string content body", () => {
    const p = writeTranscript("strc.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", isApiErrorMessage: true, apiErrorStatus: 429, message: { content: "You've hit your session limit · resets 9:05am (Europe/Istanbul)" }, timestamp: iso(NOW - 5) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.limit?.kind).toBe("session");
    expect(tx.limit?.resetText).toBe("9:05am");
  });
  it("distinguishes 12pm (noon) from 12am (midnight)", () => {
    const noon = parseResetToEpoch("12:00pm", NOW);
    const mid = parseResetToEpoch("12:00am", NOW);
    expect(noon).toBeDefined();
    expect(mid).toBeDefined();
    expect(noon).not.toBe(mid);
  });
});

describe("scanTokenUsage edges", () => {
  const usage = (sec: number, inp: number) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: inp, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }, timestamp: iso(sec) });

  it("waits for a complete final line (no trailing newline) then counts it", () => {
    const p = path.join(tmp, "nonl.jsonl");
    fs.writeFileSync(p, usage(NOW - 600, 700)); // no trailing newline
    const off = path.join(tmp, "o.json");
    const buck = path.join(tmp, "b.json");
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile: off, bucketsFile: buck }).fiveHour).toBe(0);
    fs.appendFileSync(p, "\n");
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile: off, bucketsFile: buck }).fiveHour).toBe(700);
  });

  it("re-backfills after the file is truncated/rotated", () => {
    const p = path.join(tmp, "rot.jsonl");
    fs.writeFileSync(p, usage(NOW - 600, 1000) + "\n" + usage(NOW - 500, 2000) + "\n");
    const off = path.join(tmp, "or.json");
    const buck = path.join(tmp, "br.json");
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile: off, bucketsFile: buck }).fiveHour).toBe(3000);
    fs.writeFileSync(p, usage(NOW - 100, 500) + "\n"); // truncate/rotate
    expect(scanTokenUsage([{ path: p }], NOW, { offsetsFile: off, bucketsFile: buck }).fiveHour).toBe(3500);
  });
});

describe("more branch coverage", () => {
  it("classifyLimit: session limit with no reset clock has undefined resetText", () => {
    const r = classifyLimit("You've hit your session limit", 429);
    expect(r?.kind).toBe("session");
    expect(r?.resetText).toBeUndefined();
  });

  it("parseTranscriptTail: a 429 with non-limit text is api_error with no limit", () => {
    const p = writeTranscript("n429.jsonl", [
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, message: { content: [{ type: "text", text: "429 too many requests, retry" }] }, timestamp: iso(NOW - 5) },
    ]);
    const tx = parseTranscriptTail(p);
    expect(tx.convKind).toBe("api_error");
    expect(tx.limit).toBeUndefined();
  });

  it("parseTranscriptTail: tool_use detected via a content block without stop_reason", () => {
    const p = writeTranscript("tub.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", message: { content: [{ type: "tool_use", name: "Read" }] }, timestamp: iso(NOW - 3) },
    ]);
    expect(parseTranscriptTail(p).convKind).toBe("tool_use");
  });

  it("rate-limit sub, no-cwd, permission_mode/message tooltip, unknown entrypoint, dedup", () => {
    const rate = writeTranscript("rate.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(NOW - 30) },
      { type: "assistant", isApiErrorMessage: true, apiErrorStatus: 429, message: { content: [{ type: "text", text: "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited" }] }, timestamp: iso(NOW - 10) },
    ]);
    const noCwd = writeTranscript("nocwd.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 3) },
    ]);
    const st = fs.statSync(rate);
    const hooks = new Map<string, HookStatus>();
    hooks.set("rate", { session_id: "rate", state: "working", ts: NOW - 31, cwd: "/repo", transcript_path: rate });
    hooks.set("nc", { session_id: "nc", state: "waiting", ts: NOW - 1, transcript_path: noCwd, permission_mode: "bypassPermissions", message: "needs permission to use Bash" });
    const views = collectSessions({
      now: NOW,
      hookStatuses: hooks,
      extraTranscripts: [{ sessionId: "rate", path: rate, mtimeMs: st.mtimeMs }],
      maxAgeSec: 24 * 3600,
      hideEndedOlderThanSec: 24 * 3600,
    });
    const rl = views.find((v) => v.sessionId === "rate");
    expect(rl?.bucket).toBe("limited");
    expect(rl?.sub).toBe("rate limited");
    const nc = views.find((v) => v.sessionId === "nc");
    expect(nc?.bucket).toBe("attention");
    expect(nc?.sub).toBe("waiting for you");
    expect(nc?.cwdLabel).toBeUndefined();
    expect(nc?.tooltip).toContain("mode: bypassPermissions");
    expect(nc?.tooltip).toContain("notification: needs permission");
  });

  it("readLimits rejects an array; tokensOfLine handles missing fields; scan skips invalid ts", () => {
    const f = path.join(tmp, "arr.json");
    fs.writeFileSync(f, JSON.stringify([1, 2, 3]));
    expect(readLimits(f)).toBeUndefined();
    const p = writeTranscript("part.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: 800 } }, timestamp: iso(NOW - 600) },
      { type: "assistant", message: { content: [{ type: "text", text: "y" }], usage: { input_tokens: 100 } }, timestamp: "not-a-date" },
    ]);
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile: path.join(tmp, "po.json"), bucketsFile: path.join(tmp, "pb.json") });
    expect(u.fiveHour).toBe(800);
  });
});

describe("defensive branch coverage", () => {
  it("handles an empty transcript and an assistant line with no message", () => {
    const empty = path.join(tmp, "empty.jsonl");
    fs.writeFileSync(empty, "");
    expect(parseTranscriptTail(empty).convKind).toBe("none");
    const noMsg = writeTranscript("nomsg.jsonl", [{ type: "assistant", timestamp: iso(NOW - 3) }]);
    expect(parseTranscriptTail(noMsg).convKind).toBe("assistant_other");
  });

  it("respects the per-call byte budget across files (deferring later files)", () => {
    const usage = (sec: number, inp: number) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: inp, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }, timestamp: iso(sec) });
    const f1 = path.join(tmp, "f1.jsonl");
    const f2 = path.join(tmp, "f2.jsonl");
    fs.writeFileSync(f1, usage(NOW - 600, 1000) + "\n");
    fs.writeFileSync(f2, usage(NOW - 500, 2000) + "\n");
    const off = path.join(tmp, "bo.json");
    const buck = path.join(tmp, "bb.json");
    const size1 = fs.statSync(f1).size;
    const u1 = scanTokenUsage([{ path: f1 }, { path: f2 }], NOW, { offsetsFile: off, bucketsFile: buck, maxBytesPerCall: size1 });
    expect(u1.fiveHour).toBe(1000); // f2 deferred this call
    const u2 = scanTokenUsage([{ path: f1 }, { path: f2 }], NOW, { offsetsFile: off, bucketsFile: buck, maxBytesPerCall: size1 });
    expect(u2.fiveHour).toBe(3000); // f2 picked up next call
  });
});

describe("appendLimitsHistory", () => {
  it("appends a point and throttles a second write within the gap", () => {
    const file = path.join(tmp, "hist.jsonl");
    const t0 = 1_780_000_000;
    appendLimitsHistory({ src: "ext", fh: 4, sd: 1, ts: t0 }, file, 55);
    appendLimitsHistory({ src: "ext", fh: 5, sd: 1, ts: t0 + 10 }, file, 55);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]).fh).toBe(4);
  });
  it("writes again after the gap has passed", () => {
    const file = path.join(tmp, "hist2.jsonl");
    appendLimitsHistory({ src: "ext", fh: 4, ts: 1_780_000_000 }, file, 0);
    appendLimitsHistory({ src: "ext", fh: 6, ts: 1_780_000_100 }, file, 0);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);
  });
});

describe("scanTokenUsage offset pruning", () => {
  it("drops offsets for transcripts far outside the scan set", () => {
    const offsetsFile = path.join(tmp, "offsets.json");
    const bucketsFile = path.join(tmp, "buckets.json");
    const stale: Record<string, { offset: number; size: number }> = {};
    for (let i = 0; i < 150; i++) stale[`/gone/tx-${i}.jsonl`] = { offset: 100, size: 100 };
    fs.writeFileSync(offsetsFile, JSON.stringify(stale));
    scanTokenUsage([], 1_780_000_000, { offsetsFile, bucketsFile });
    const after = JSON.parse(fs.readFileSync(offsetsFile, "utf8"));
    expect(Object.keys(after).length).toBe(0);
  });
  it("keeps offsets when the map is small (below the prune threshold)", () => {
    const offsetsFile = path.join(tmp, "offsets2.json");
    const bucketsFile = path.join(tmp, "buckets2.json");
    fs.writeFileSync(offsetsFile, JSON.stringify({ "/gone/a.jsonl": { offset: 1, size: 1 } }));
    scanTokenUsage([], 1_780_000_000, { offsetsFile, bucketsFile });
    const after = JSON.parse(fs.readFileSync(offsetsFile, "utf8"));
    expect(Object.keys(after).length).toBe(1);
  });
});

describe("scanTokenUsage v2 breakdowns", () => {
  function modelLine(sec: number, input: number, model: string) {
    return {
      type: "assistant",
      message: { content: [{ type: "text", text: "x" }], model, usage: { input_tokens: input, output_tokens: 0 } },
      timestamp: iso(sec),
    };
  }

  it("tracks per-session and per-model buckets", () => {
    const p1 = writeTranscript("sess-a.jsonl", [modelLine(NOW - 1800, 1000, "claude-fable-5")]);
    const p2 = writeTranscript("sess-b.jsonl", [modelLine(NOW - 1800, 300, "claude-haiku-4-5-20251001")]);
    const offsetsFile = path.join(tmp, "o.json");
    const bucketsFile = path.join(tmp, "b.json");
    const u = scanTokenUsage([{ path: p1 }, { path: p2 }], NOW, { offsetsFile, bucketsFile });
    expect(u.bySession5h["sess-a"]).toBe(1000);
    expect(u.bySession5h["sess-b"]).toBe(300);
    expect(u.byModel7d["claude-fable-5"].tokens).toBe(1000);
    expect(u.byModel7d["claude-haiku-4-5-20251001"].inTok).toBe(300);
    expect(u.byModel7d["claude-fable-5"].crTok).toBe(0);
  });

  it("migrates a v1 buckets file (plain hour map) without losing totals", () => {
    const offsetsFile = path.join(tmp, "o2.json");
    const bucketsFile = path.join(tmp, "b2.json");
    const hour = Math.floor((NOW - 3600) / 3600);
    fs.writeFileSync(bucketsFile, JSON.stringify({ [hour]: 5000 }));
    const u = scanTokenUsage([], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(5000);
    const after = JSON.parse(fs.readFileSync(bucketsFile, "utf8"));
    expect(after.v).toBe(3);
    expect(after.global[String(hour)]).toBe(5000);
  });

  it("wipes a stale v2 store (pre-dedup, inflated totals) instead of migrating it", () => {
    const offsetsFile = path.join(tmp, "o3.json");
    const bucketsFile = path.join(tmp, "b3.json");
    const hour = Math.floor((NOW - 3600) / 3600);
    // A v2 store as it would have looked pre-fix: inflated 2-3x by the duplicate-line bug.
    fs.writeFileSync(
      bucketsFile,
      JSON.stringify({ v: 2, global: { [hour]: 15000 }, session: {}, model: {} }),
    );
    const u = scanTokenUsage([], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(0); // wiped, not carried forward inflated
    const after = JSON.parse(fs.readFileSync(bucketsFile, "utf8"));
    expect(after.v).toBe(3);
    expect(after.global).toEqual({});
  });

  it("drops stale byte offsets on a version wipe so recent history is re-counted with dedup", () => {
    const offsetsFile = path.join(tmp, "o3b.json");
    const bucketsFile = path.join(tmp, "b3b.json");
    // A transcript whose bytes were already fully counted (inflated) by the v2 code:
    // one turn duplicated across two lines with the same requestId.
    const line = (req: string) => ({
      type: "assistant",
      requestId: req,
      message: { content: [{ type: "text", text: "x" }], model: "claude-sonnet-5", usage: { input_tokens: 700, output_tokens: 300 } },
      timestamp: iso(NOW - 1800),
    });
    const p = writeTranscript("wipe-refill.jsonl", [line("req_1"), line("req_1")]);
    const size = fs.statSync(p).size;
    // v2-era state: offsets at EOF (bytes consumed), inflated bucket store.
    fs.writeFileSync(offsetsFile, JSON.stringify({ [p]: { offset: size, size } }));
    fs.writeFileSync(
      bucketsFile,
      JSON.stringify({ v: 2, global: { [String(Math.floor((NOW - 1800) / 3600))]: 2000 }, session: {}, model: {} }),
    );
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    // Without the offset drop this would be 0 (EOF offsets freeze every total);
    // with it, the file's tail re-counts under dedup: one turn, once.
    expect(u.fiveHour).toBe(1000);
    const offAfter = JSON.parse(fs.readFileSync(offsetsFile, "utf8"));
    expect(offAfter[p].offset).toBe(size); // re-consumed to EOF
    expect(offAfter[p].lastReq).toBe("req_1");
  });

  it("tracks per-model cache-read tokens separately from the headline token total", () => {
    const withCache = (sec: number, input: number, cacheRead: number, model: string) => ({
      type: "assistant",
      message: { content: [{ type: "text", text: "x" }], model, usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: cacheRead } },
      timestamp: iso(sec),
    });
    const p = writeTranscript("cr.jsonl", [withCache(NOW - 1800, 1000, 50000, "claude-sonnet-5")]);
    const offsetsFile = path.join(tmp, "o4.json");
    const bucketsFile = path.join(tmp, "b4.json");
    const u = scanTokenUsage([{ path: p }], NOW, { offsetsFile, bucketsFile });
    expect(u.fiveHour).toBe(1000); // cache-read excluded from the headline total
    expect(u.byModel7d["claude-sonnet-5"].crTok).toBe(50000);
    expect(u.byModel7d["claude-sonnet-5"].inTok).toBe(1000);
  });
});

describe("official usage snapshot", () => {
  it("round-trips and rejects garbage", () => {
    const file = path.join(tmp, "snap.json");
    const snap = {
      gauges: [{ key: "session", label: "Session (5h)", pct: 42, resetMs: 1780000000000 }],
      ts: 1_780_000_000,
      backoffUntil: 1_780_000_300,
      backoffSec: 120,
    };
    writeOfficialSnapshot(snap, file);
    const back = readOfficialSnapshot(file)!;
    expect(back.gauges[0].pct).toBe(42);
    expect(back.backoffSec).toBe(120);
    fs.writeFileSync(file, "not json");
    expect(readOfficialSnapshot(file)).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ ts: "x", gauges: {} }));
    expect(readOfficialSnapshot(file)).toBeUndefined();
  });
});

describe("account registry", () => {
  it("round-trips through the accounts file and tolerates garbage", () => {
    const file = path.join(tmp, "accounts.json");
    expect(readAccountsFile(file)).toEqual({ v: 1, accounts: [], activeId: undefined });

    let f: AccountsFile = { v: 1, accounts: [] };
    f = upsertActiveAccount(f, { id: "uuid-a", email: "bilal@glossgo.com", tokenExpiresAt: 111 }, 1000);
    writeAccountsFile(f, file);
    const back = readAccountsFile(file);
    expect(back.activeId).toBe("uuid-a");
    expect(back.accounts).toHaveLength(1);
    expect(back.accounts[0]).toMatchObject({ id: "uuid-a", email: "bilal@glossgo.com", tokenExpiresAt: 111 });

    fs.writeFileSync(file, "not json");
    expect(readAccountsFile(file)).toEqual({ v: 1, accounts: [], activeId: undefined });
    fs.writeFileSync(file, JSON.stringify({ accounts: [{ id: 5 }, { id: "ok", email: "x@y.z", lastSeenTs: 2 }] }));
    expect(readAccountsFile(file).accounts).toEqual([{ id: "ok", email: "x@y.z", lastSeenTs: 2 }]);
  });

  it("upsertActiveAccount keeps a known Team seat tier when the keychain only says team", () => {
    let f: AccountsFile = { v: 1, accounts: [{ id: "t", email: "t@x.com", lastSeenTs: 1, tier: "team_tier_1" }] };
    f = upsertActiveAccount(f, { id: "t", email: "t@x.com", tier: "team" }, 2);
    expect(f.accounts[0].tier).toBe("team_tier_1");
    f = upsertActiveAccount(f, { id: "t", email: "t@x.com", tier: "default_claude_max_20x" }, 3);
    expect(f.accounts[0].tier).toBe("default_claude_max_20x");
    f = upsertActiveAccount({ v: 1, accounts: [] }, { id: "n", email: "n@x.com", tier: "team" }, 4);
    expect(f.accounts[0].tier).toBe("team");
  });

  it("upsertActiveAccount switches the active id, keeps history, and preserves expiry", () => {
    let f: AccountsFile = { v: 1, accounts: [] };
    f = upsertActiveAccount(f, { id: "a", email: "a@x.com", tokenExpiresAt: 111 }, 1000);
    f = upsertActiveAccount(f, { id: "b", email: "b@x.com", tokenExpiresAt: 222 }, 2000);
    expect(f.activeId).toBe("b");
    expect(f.accounts.map((a) => a.id)).toEqual(["b", "a"]);

    // Re-login to "a" without a known expiry keeps the previously stored one.
    f = upsertActiveAccount(f, { id: "a", email: "a@x.com" }, 3000);
    expect(f.activeId).toBe("a");
    expect(f.accounts[0]).toMatchObject({ id: "a", lastSeenTs: 3000, tokenExpiresAt: 111 });
    expect(f.accounts).toHaveLength(2);
  });

  it("officialUsageFileFor sanitizes ids into distinct per-account paths", () => {
    const a = officialUsageFileFor("1c51b773-d698-4dcf-80cd-bde382be8604");
    const b = officialUsageFileFor("2d62c884-e7a9-5eda-91de-cef493cf9715");
    expect(a).toMatch(/official-usage-1c51b773-d698-4d\.json$/);
    expect(a).not.toBe(b);
    expect(officialUsageFileFor("../evil/../path")).toMatch(/official-usage-evilpath\.json$/);
    expect(officialUsageFileFor("")).toMatch(/official-usage-default\.json$/);
  });

  it("writes through a temp file of its own: another window's temp is never truncated, none is left behind", () => {
    const file = path.join(tmp, "accounts.json");
    const foreign = `${file}.tmp`; // another window mid-write (the fixed temp name of 2.21.0 and older)
    fs.writeFileSync(foreign, '{"v":1,"accou');
    const f = upsertActiveAccount({ v: 1, accounts: [{ id: "a", email: "a@x.com", lastSeenTs: 1 }] }, { id: "b", email: "b@x.com" }, 2);
    writeAccountsFile(f, file);
    writeAccountsFile(f, file);
    expect(readAccountsFile(file)).toEqual(f);
    expect(fs.readFileSync(foreign, "utf8")).toBe('{"v":1,"accou'); // untouched: its owner's rename still finds it
    expect(fs.readdirSync(tmp).sort()).toEqual(["accounts.json", "accounts.json.tmp"]);

    const blocked = path.join(tmp, "official-usage.json");
    fs.mkdirSync(path.join(blocked, "sub"), { recursive: true }); // a directory in the way: the rename fails
    writeOfficialSnapshot({ gauges: [], ts: 1 }, blocked);
    expect(fs.readdirSync(tmp).filter((n) => n.startsWith("official-usage.json."))).toEqual([]); // its temp was removed
  });

  it("tokenStale survives the snapshot round-trip", () => {
    const file = path.join(tmp, "snap-acct.json");
    writeOfficialSnapshot({ gauges: [{ key: "session", label: "Session (5h)", pct: 7, resetMs: null }], ts: 123, tokenStale: true }, file);
    expect(readOfficialSnapshot(file)!.tokenStale).toBe(true);
  });
});

// --- phantom hook records ---------------------------------------------------

describe("phantom hook records", () => {
  const NOW_S = 1_800_000_000;
  const mk = (over: Partial<HookStatus>): HookStatus =>
    ({ session_id: "s1", state: "idle", event: "SessionStart", ts: NOW_S - 30, cwd: "/x", ...over }) as HookStatus;
  const collect = (h: HookStatus, alive: boolean | undefined, hasOpenTab?: () => boolean) =>
    collectSessions({
      now: NOW_S,
      hookStatuses: new Map([[h.session_id, h]]),
      extraTranscripts: [],
      effortSettings: { level: "high" },
      pidAlive: () => alive,
      hasOpenTab,
    });

  it("hides idle record with dead pid and no transcript", () => {
    expect(collect(mk({ pid: 99999999, transcript_path: path.join(tmp, "nope.jsonl") }), false)).toHaveLength(0);
  });
  it("shows idle record with alive pid, 30s old, no transcript", () => {
    expect(collect(mk({ pid: 1, transcript_path: path.join(tmp, "nope.jsonl") }), true)).toHaveLength(1);
  });
  it("holds back a fresh startup record without a transcript for a minute, and without a live pid", () => {
    const none = path.join(tmp, "nope.jsonl");
    const start = (over: Partial<HookStatus>) => mk({ source: "startup", transcript_path: none, ...over });
    expect(collect(start({ pid: 1 }), true)).toHaveLength(0); // 30 s old: an account probe would still run
    expect(collect(start({ pid: 1, ts: NOW_S - 61 }), true)).toHaveLength(1);
    expect(collect(start({ ts: NOW_S - 61 }), undefined)).toHaveLength(0); // no known live process
    expect(collect(start({ pid: 1, source: "clear" }), true)).toHaveLength(1); // after /clear: at once
    expect(collect(start({ pid: 1, event: "Notification" }), true)).toHaveLength(1); // past its start
  });
  it("treats a conversation nobody wrote in yet like a missing transcript: a cleared or new tab leaves the list after ten minutes", () => {
    const at = (ago: number) => new Date((NOW_S - ago) * 1000).toISOString();
    const lines = (ago: number) => [
      { type: "custom-title", customTitle: "GLOSSGO s1" },
      { type: "attachment", entrypoint: "claude-vscode", timestamp: at(ago) },
      { type: "user", isMeta: true, timestamp: at(ago), message: { content: "<local-command-caveat>x</local-command-caveat>" } },
      { type: "user", timestamp: at(ago), message: { content: "<command-name>/clear</command-name>" } },
    ];
    const row = (ago: number, over: Partial<HookStatus> = {}, more: object[] = []) =>
      collect(mk({ pid: 1, source: "resume", transcript_path: writeTranscript(`blank${ago}.jsonl`, [...lines(ago), ...more]), ...over }), true, () => true);
    expect(row(300)).toHaveLength(1);
    expect(row(900)).toHaveLength(0); // the window was reloaded 30 s ago: still nothing in it
    expect(row(900, { state: "ended", event: "SessionEnd" })).toHaveLength(0);
    expect(row(900, { state: "working", event: "UserPromptSubmit" })).toHaveLength(1); // its first prompt is on the way
    expect(row(900, {}, [{ type: "user", timestamp: at(800), message: { content: "hello" } }])).toHaveLength(1);
  });
  it("shows a fresh startup record at once when this window started its terminal (a remote new session)", () => {
    const h = mk({ source: "startup", pid: 1, transcript_path: path.join(tmp, "nope.jsonl") });
    const views = collectSessions({
      now: NOW_S,
      hookStatuses: new Map([[h.session_id, h]]),
      extraTranscripts: [],
      effortSettings: { level: "high" },
      pidAlive: () => true,
      resumePids: new Map([["s1", 1]]),
    });
    expect(views.map((v) => v.sessionId)).toEqual(["s1"]);
  });
  it("a record with a transcript is no phantom, but with a dead pid it shows only while its tab is open", () => {
    const t = path.join(tmp, "t.jsonl");
    fs.writeFileSync(t, JSON.stringify({ type: "user", message: { role: "user", content: "hi" }, timestamp: new Date(NOW_S * 1000).toISOString() }) + "\n");
    const dead = mk({ pid: 99999999, transcript_path: t });
    expect(isPhantom(dead, NOW_S, { alive: () => false })).toBe(false);
    expect(collect(dead, false)).toHaveLength(0);
    expect(collect(dead, false, () => true)).toHaveLength(1);
  });
  it("isPhantom: ended without transcript, and old without pid", () => {
    const exists = () => false;
    expect(isPhantom(mk({ state: "ended" }), NOW_S, { exists, alive: () => true })).toBe(true);
    expect(isPhantom(mk({ ts: NOW_S - 700 }), NOW_S, { exists, alive: () => undefined })).toBe(true);
    expect(isPhantom(mk({}), NOW_S, { exists, alive: () => true })).toBe(false);
  });
  it("pidAlive: own pid alive, invalid undefined", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(undefined)).toBeUndefined();
  });
  it("cleanup removes phantoms, keeps live-tab and transcript records", () => {
    const real = Math.floor(Date.now() / 1000);
    const t = path.join(tmp, "t.jsonl");
    fs.writeFileSync(t, "{}\n");
    const w = (n: string, h: HookStatus) => fs.writeFileSync(path.join(tmp, n), JSON.stringify(h));
    w("phantom.json", mk({ session_id: "phantom", ts: real - 3000, transcript_path: path.join(tmp, "none.jsonl") }));
    w("live.json", mk({ session_id: "live", pid: process.pid, ts: real - 30, transcript_path: path.join(tmp, "none2.jsonl") }));
    w("withtx.json", mk({ session_id: "withtx", ts: real - 3000, transcript_path: t }));
    const removed = cleanupEndedMonitorFiles(real, 12 * 3600 * 1000, tmp);
    expect(removed).toBe(1);
    expect(fs.existsSync(path.join(tmp, "phantom.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "live.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "withtx.json"))).toBe(true);
  });
});

// --- a remote new session before its first prompt ---------------------------

describe("a remote new session before its first prompt", () => {
  const NOW_S = 1_800_000_000;
  const sid = "63f908d4-1308-4f5f-a58e-2d5badd0c438";
  const record = (over: Partial<HookStatus> = {}): HookStatus =>
    ({
      session_id: sid,
      provider: "claude",
      state: "idle",
      event: "SessionStart",
      source: "startup",
      ts: NOW_S - 30,
      cwd: "/Users/x/REPOS",
      transcript_path: path.join(tmp, `${sid}.jsonl`), // written on the first prompt
      pid: 4242,
      ...over,
    }) as HookStatus;
  // This window started the session's terminal (resumeRegistry livePids).
  const collect = (hooks: Map<string, HookStatus>, alive: boolean) =>
    collectSessions({
      now: NOW_S,
      hookStatuses: hooks,
      extraTranscripts: [],
      effortSettings: { level: "high" },
      pidAlive: () => alive,
      resumePids: new Map([[sid, 4242]]),
    });

  it("is listed from its hook record; a status-line payload with its id is no record", async () => {
    const dir = path.join(tmp, "monitor");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(record()));
    // statusline.sh saves every render's payload: the session id, but no state, time or pid.
    fs.writeFileSync(
      path.join(dir, "statusline-last-raw.json"),
      JSON.stringify({ session_id: sid, transcript_path: record().transcript_path, cwd: "/Users/x/REPOS", model: { id: "claude-opus-5-5" } }),
    );
    fs.writeFileSync(path.join(dir, "tabs-debug.json"), JSON.stringify({ session_id: "other-session" }));
    const hooks = await readHookStatuses(dir);
    expect([...hooks.keys()]).toEqual([sid]);
    expect(hooks.get(sid)).toMatchObject({ state: "idle", ts: NOW_S - 30, pid: 4242 });
    const views = collect(hooks, true);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ sessionId: sid, bucket: "attention", sub: "your turn", title: "session 63f908d4", pid: 4242 });
    expect(groupOf(views[0])).toBe("done"); // the remote snapshot's yourTurn
  });

  it("stays listed past the 10-minute phantom grace while its process runs, and goes once it ends", () => {
    const hooks = new Map([[sid, record({ ts: NOW_S - 1200 })]]);
    expect(collect(hooks, true).map((v) => v.sessionId)).toEqual([sid]);
    expect(collect(hooks, false)).toHaveLength(0);
  });
});

describe("metadata-only transcript rewrites do not count as activity", () => {
  const collect = (hooks: HookStatus[], extra: RecentTranscript[], maxAgeSec = 6 * 3600) => {
    const m = new Map<string, HookStatus>();
    for (const h of hooks) m.set(h.session_id, h);
    return collectSessions({ now: NOW, hookStatuses: m, extraTranscripts: extra, maxAgeSec, hideEndedOlderThanSec: 24 * 3600 });
  };
  const rt = (sessionId: string, p: string): RecentTranscript => ({ sessionId, path: p, mtimeMs: fs.statSync(p).mtimeMs });

  it("hides a hook-less transcript whose last timestamped line is days old even when its mtime is fresh", () => {
    const old = NOW - 3 * 86400;
    const p = writeTranscript("mt-old.jsonl", [
      { type: "user", entrypoint: "claude-vscode", cwd: "/repo", message: { content: [{ type: "text", text: "q" }] }, timestamp: iso(old - 10) },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(old) },
      { type: "cost-state" },
      { type: "last-prompt", lastPrompt: "q" },
    ]);
    fs.utimesSync(p, NOW, NOW); // Claude Code rewrote metadata lines just now
    expect(collect([], [rt("mt-old", p)]).find((v) => v.sessionId === "mt-old")).toBeUndefined();
  });

  it("reports the newest timestamped line, not the file mtime, as last activity", () => {
    const p = writeTranscript("mt-hook.jsonl", [
      { type: "assistant", entrypoint: "claude-vscode", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: iso(NOW - 7200) },
      { type: "cost-state" },
    ]);
    fs.utimesSync(p, NOW, NOW);
    const v = collect([{ session_id: "mt-hook", state: "idle", ts: NOW - 7200, cwd: "/repo", transcript_path: p }], []).find((x) => x.sessionId === "mt-hook");
    expect(v?.sub).toBe("your turn");
    expect(v?.lastActivityMs).toBe((NOW - 7200) * 1000);
    expect(v?.detail).toContain("2h");
  });

  it("falls back to the file mtime only when nothing carries a timestamp", () => {
    const p = writeTranscript("mt-meta.jsonl", [{ type: "ai-title", aiTitle: "Fresh tab" }]);
    fs.utimesSync(p, NOW - 30, NOW - 30);
    const v = collect([], [rt("mt-meta", p)]).find((x) => x.sessionId === "mt-meta");
    expect(v?.lastActivityMs).toBe((NOW - 30) * 1000);
  });
});
