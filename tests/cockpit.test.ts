import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { collectSessions, type HookStatus } from "../src/core";
import {
  CockpitStateReader,
  FOCUS_TIMEOUT_MS,
  cockpitBinary,
  cockpitSendRefusal,
  cockpitStateFile,
  focusCockpitSession,
  focusIfCockpit,
  mergeCockpitSessions,
  parseCockpitState,
  type CockpitSession,
  type CockpitSnapshot,
  type ExecFileLike,
} from "../src/providers/cockpit";
import { defaultCapabilities, sessionKey, type SessionView } from "../src/providers/types";
import { groupOf } from "../src/view";

const NOW = Math.floor(Date.parse("2026-11-28T12:00:00.000Z") / 1000);
const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const SID3 = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-cockpit-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const cwdOf = (name: string): string => path.join(os.tmpdir(), "csm-cockpit-work", name);

function row(overrides: Partial<CockpitSession> = {}): CockpitSession {
  return {
    sessionId: SID,
    cliPid: 51234,
    cwd: cwdOf("repo"),
    state: "running",
    closedAt: null,
    window: { name: "repo", pid: 40417 },
    ...overrides,
  };
}

function stateText(sessions: unknown[], top: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, pid: 4192, updatedAt: "2026-11-28T11:59:00.000Z", sessions, ...top });
}

function snapshot(sessions: CockpitSession[]): CockpitSnapshot {
  return { updatedAtMs: Date.parse("2026-11-28T11:59:00.000Z"), sessions };
}

function claudeView(sessionId: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    key: sessionKey("claude", sessionId),
    provider: "claude",
    sessionId,
    title: "Fix the parser",
    bucket: "attention",
    sub: "your turn",
    detail: "1m · repo",
    tooltip: "Fix the parser\nprovider: Claude\nstatus: your turn\nid: " + sessionId,
    capabilities: defaultCapabilities("claude", { transcript: true, kill: true }),
    cwd: cwdOf("repo"),
    lastActivityMs: (NOW - 60) * 1000,
    pid: 51234,
    stale: false,
    matchLabels: ["Fix the parser"],
    ...overrides,
  };
}

describe("cockpitStateFile", () => {
  it("is under ~/.claude/state/cockpit, or in COCKPIT_STATE_DIR when that is an absolute path", () => {
    const home = path.join(os.tmpdir(), "csm-home");
    expect(cockpitStateFile({}, home)).toBe(path.join(home, ".claude", "state", "cockpit", "sessions.json"));
    expect(cockpitStateFile({ COCKPIT_STATE_DIR: dir }, home)).toBe(path.join(dir, "sessions.json"));
    expect(cockpitStateFile({ COCKPIT_STATE_DIR: "relative/state" }, home)).toBe(path.join(home, ".claude", "state", "cockpit", "sessions.json"));
    expect(cockpitStateFile({ COCKPIT_STATE_DIR: "" }, home)).toBe(path.join(home, ".claude", "state", "cockpit", "sessions.json"));
  });
});

describe("parseCockpitState", () => {
  it("reads a version 1 file", () => {
    const parsed = parseCockpitState(stateText([row(), row({ sessionId: SID2, state: "hibernated", cliPid: null, window: null, closedAt: 1_700_000_000_000 })]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.pid).toBe(4192);
    expect(parsed.skipped).toBe(0);
    expect(parsed.snapshot.updatedAtMs).toBe(Date.parse("2026-11-28T11:59:00.000Z"));
    expect(parsed.snapshot.sessions.map((s) => [s.sessionId, s.state, s.cliPid, s.window?.name ?? null])).toEqual([
      [SID, "running", 51234, "repo"],
      [SID2, "hibernated", null, null],
    ]);
  });

  it("reads nothing from a file of another version, malformed JSON or a malformed top level", () => {
    expect(parseCockpitState(stateText([row()], { version: 2 }))).toEqual({ ok: false, reason: "version is not 1" });
    expect(parseCockpitState("{ not json").ok).toBe(false);
    expect(parseCockpitState("[]").ok).toBe(false);
    expect(parseCockpitState(stateText([row()], { pid: 0 })).ok).toBe(false);
    expect(parseCockpitState(stateText([row()], { updatedAt: "yesterday" })).ok).toBe(false);
    expect(parseCockpitState(stateText([row()], { sessions: {} })).ok).toBe(false);
  });

  it("skips malformed and repeated rows and keeps the others", () => {
    const parsed = parseCockpitState(
      stateText([
        row(),
        row({ sessionId: "not-a-uuid" }),
        { ...row({ sessionId: SID2 }), state: "sleeping" },
        { ...row({ sessionId: SID2 }), cliPid: undefined },
        { ...row({ sessionId: SID2 }), window: { name: "x" } },
        row({ state: "idle" }), // the same id again
        "row",
        row({ sessionId: SID3, state: "waiting" }),
      ]),
    );
    expect(parsed.ok && parsed.snapshot.sessions.map((s) => [s.sessionId, s.state])).toEqual([
      [SID, "running"],
      [SID3, "waiting"],
    ]);
    expect(parsed.ok && parsed.skipped).toBe(6);
  });
});

describe("CockpitStateReader", () => {
  const file = () => path.join(dir, "sessions.json");

  it("is inert without the file: no session, no log", async () => {
    const log = vi.fn();
    const reader = new CockpitStateReader({ file: path.join(dir, "missing", "sessions.json"), log });
    expect(await reader.read()).toEqual({ updatedAtMs: 0, sessions: [] });
    expect(log).not.toHaveBeenCalled();
  });

  it("reads the sessions while the daemon's pid runs, and none once it is gone", async () => {
    fs.writeFileSync(file(), stateText([row()], { pid: process.pid }));
    const alive = new CockpitStateReader({ file: file(), log: vi.fn() });
    expect((await alive.read()).sessions.map((s) => s.sessionId)).toEqual([SID]);
    let running = true;
    const watched = new CockpitStateReader({ file: file(), log: vi.fn(), alive: () => running });
    expect((await watched.read()).sessions).toHaveLength(1);
    running = false; // the daemon died without its last write: the file did not change
    expect((await watched.read()).sessions).toEqual([]);
  });

  it("parses again only after the file changed, and logs a bad file once per version", async () => {
    fs.writeFileSync(file(), "{ broken");
    const log = vi.fn();
    const readFile = vi.fn((f: string) => fs.promises.readFile(f, "utf8"));
    const reader = new CockpitStateReader({ file: file(), log, readFile, alive: () => true });
    expect((await reader.read()).sessions).toEqual([]);
    expect((await reader.read()).sessions).toEqual([]);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/^cockpit: state file ignored \(not JSON\)/);
    fs.writeFileSync(file(), stateText([row()]));
    expect((await reader.read()).sessions).toHaveLength(1);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("reads nothing from a file of an unknown version and logs it", async () => {
    fs.writeFileSync(file(), stateText([row()], { version: 7 }));
    const log = vi.fn();
    expect((await new CockpitStateReader({ file: file(), log, alive: () => true }).read()).sessions).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("version is not 1"));
  });
});

describe("mergeCockpitSessions", () => {
  it("returns the rows unchanged without cockpit sessions", () => {
    const views = [claudeView(SID), claudeView(SID2)];
    expect(mergeCockpitSessions(views, snapshot([]), { now: NOW })).toBe(views);
  });

  it("marks the Claude row of a held session instead of adding a second row, with its tab-based capabilities off", () => {
    const merged = mergeCockpitSessions([claudeView(SID), claudeView(SID2)], snapshot([row({ state: "idle" })]), { now: NOW });
    expect(merged).toHaveLength(2);
    const hosted = merged.find((v) => v.sessionId === SID)!;
    expect([hosted.key, hosted.provider, hosted.host, hosted.title, hosted.sub]).toEqual([`claude:${SID}`, "claude", "cockpit", "Fix the parser", "your turn"]);
    expect(hosted.capabilities).toEqual({ focus: true, transcript: true, resume: false, kill: false, bulkInput: false });
    expect(hosted.tooltip).toContain("host: cockpit (idle)");
    expect(merged.find((v) => v.sessionId === SID2)).toEqual(claudeView(SID2));
  });

  it("fills in what the hooks cannot know: a question open in the panel, a CLI asleep or ended", () => {
    const waiting = mergeCockpitSessions([claudeView(SID, { bucket: "working", sub: "working", tooltip: "t\nstatus: working" })], snapshot([row({ state: "waiting" })]), { now: NOW })[0];
    expect([waiting.bucket, waiting.sub, groupOf(waiting)]).toEqual(["attention", "waiting for you", "waiting"]);
    expect(waiting.tooltip).toContain("status: waiting for you");
    const asleep = mergeCockpitSessions([claudeView(SID, { bucket: "working", sub: "working (stalled?)", stale: true })], snapshot([row({ state: "hibernated", cliPid: null })]), { now: NOW })[0];
    expect([asleep.bucket, asleep.sub, asleep.stale, groupOf(asleep)]).toEqual(["attention", "hibernated", false, "done"]);
    const ended = mergeCockpitSessions([claudeView(SID)], snapshot([row({ state: "dead", cliPid: null })]), { now: NOW })[0];
    expect(ended.sub).toBe("CLI ended");
    const limited = mergeCockpitSessions([claudeView(SID, { bucket: "limited", sub: "session limit" })], snapshot([row({ state: "hibernated" })]), { now: NOW })[0];
    expect([limited.bucket, limited.sub, limited.host]).toEqual(["limited", "session limit", "cockpit"]);
    const running = mergeCockpitSessions([claudeView(SID, { bucket: "working", sub: "working" })], snapshot([row({ state: "running" })]), { now: NOW })[0];
    expect([running.bucket, running.sub]).toEqual(["working", "working"]);
  });

  it("gives a held session no Claude row shows its own row from the file", () => {
    const closedAt = (NOW - 3 * 3600) * 1000;
    const merged = mergeCockpitSessions([claudeView(SID2)], snapshot([row({ state: "hibernated", cliPid: null, window: null, closedAt })]), { now: NOW });
    expect(merged).toHaveLength(2);
    const own = merged.find((v) => v.sessionId === SID)!;
    expect(own).toMatchObject({
      key: `claude:${SID}`,
      provider: "claude",
      host: "cockpit",
      title: "session 11111111",
      bucket: "attention",
      sub: "hibernated",
      cwd: cwdOf("repo"),
      cwdLabel: "repo",
      lastActivityMs: closedAt,
      detail: "3h · repo",
      stale: false,
    });
    expect(own.pid).toBeUndefined();
    expect(own.capabilities).toEqual({ focus: true, transcript: false, resume: false, kill: false, bulkInput: false });
    expect(groupOf(own)).toBe("done");
    const running = mergeCockpitSessions([], snapshot([row({ state: "running" })]), { now: NOW })[0];
    expect([running.bucket, running.pid, running.lastActivityMs]).toEqual(["working", 51234, Date.parse("2026-11-28T11:59:00.000Z")]);
  });

  it("shows a file-only row only for the workspace folder while the list is limited to it", () => {
    const sessions = snapshot([row(), row({ sessionId: SID2, cwd: cwdOf("other") })]);
    expect(mergeCockpitSessions([], sessions, { now: NOW, workspaceCwd: cwdOf("repo") }).map((v) => v.sessionId)).toEqual([SID]);
  });
});

describe("collectSessions with the sessions the panel holds", () => {
  function transcript(name: string, entrypoint: string): string {
    const p = path.join(dir, name);
    const lines = [
      { type: "user", entrypoint, cwd: cwdOf("repo"), message: { content: [{ type: "text", text: "fix the parser" }] }, timestamp: new Date((NOW - 40) * 1000).toISOString() },
      { type: "assistant", message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, timestamp: new Date((NOW - 30) * 1000).toISOString() },
    ];
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return p;
  }

  function collect(hooks: HookStatus[], hostedSessions?: ReadonlySet<string>): SessionView[] {
    return collectSessions({
      now: NOW,
      hookStatuses: new Map(hooks.map((h) => [h.session_id, h])),
      maxAgeSec: 3600,
      effortSettings: {},
      pidAlive: () => true,
      ...(hostedSessions ? { hostedSessions } : {}),
    });
  }

  it("shows a held session although it runs through the SDK, and keeps an SDK session nobody holds hidden", () => {
    const hooks: HookStatus[] = [
      { session_id: SID, state: "idle", ts: NOW - 29, cwd: cwdOf("repo"), transcript_path: transcript("a.jsonl", "sdk-ts") },
      { session_id: SID2, state: "idle", ts: NOW - 29, cwd: cwdOf("repo"), transcript_path: transcript("b.jsonl", "sdk-ts") },
    ];
    expect(collect(hooks)).toEqual([]);
    expect(collect(hooks, new Set()).map((v) => v.sessionId)).toEqual([]);
    expect(collect(hooks, new Set([SID])).map((v) => [v.sessionId, v.sub])).toEqual([[SID, "your turn"]]);
  });

  it("keeps a held session whose CLI ended as the user's turn instead of hiding it as ended", () => {
    const hooks: HookStatus[] = [{ session_id: SID, state: "ended", event: "SessionEnd", ts: NOW - 20, cwd: cwdOf("repo"), prompt: "fix the parser", transcript_path: transcript("a.jsonl", "sdk-ts") }];
    expect(collect(hooks)).toEqual([]);
    const [held] = collect(hooks, new Set([SID]));
    expect([held.bucket, held.sub]).toEqual(["attention", "your turn"]);
    const merged = mergeCockpitSessions([held], snapshot([row({ state: "hibernated", cliPid: null })]), { now: NOW });
    expect(merged.map((v) => [v.sessionId, v.title, v.sub, v.host])).toEqual([[SID, "fix the parser", "hibernated", "cockpit"]]);
  });
});

describe("focusCockpitSession", () => {
  type Call = { file: string; args: string[]; options: Parameters<ExecFileLike>[2] };
  function fakeExec(result: { error?: (Error & { code?: string | number; killed?: boolean }) | null; stdout?: string; stderr?: string }) {
    const calls: Call[] = [];
    const run: ExecFileLike = (file, args, options, callback) => {
      calls.push({ file, args, options });
      callback(result.error ?? null, result.stdout ?? "", result.stderr ?? "");
      return undefined;
    };
    return { calls, run };
  }
  const failure = (code: string | number, extra: { killed?: boolean } = {}) => Object.assign(new Error("failed"), { code, ...extra });

  it("runs `<binary> focus <id>` without a shell and with a 3 s limit", async () => {
    const { calls, run } = fakeExec({ stdout: "focused\n" });
    expect(await focusCockpitSession(SID, run, "/opt/cockpit-test/bin/cockpit")).toEqual({ ok: true });
    expect(calls).toEqual([
      { file: "/opt/cockpit-test/bin/cockpit", args: ["focus", SID], options: { timeout: FOCUS_TIMEOUT_MS, shell: false, windowsHide: true, encoding: "utf8" } },
    ]);
    expect(FOCUS_TIMEOUT_MS).toBe(3000);
  });

  it("runs nothing for a session id that is not a UUID", async () => {
    for (const bad of ["", "abc", `${SID} --help`, `${SID}\n`, "-h", "11111111-2222-4333-8444-55555555555g"]) {
      const { calls, run } = fakeExec({});
      const r = await focusCockpitSession(bad, run, "cockpit");
      expect(r.ok).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });

  it("turns each failure into a short message", async () => {
    const message = async (result: Parameters<typeof fakeExec>[0]) => {
      const r = await focusCockpitSession(SID, fakeExec(result).run, "cockpit");
      return r.ok ? "" : r.message;
    };
    expect(await message({ error: failure(1), stderr: "cockpit: no-window: no window attached\n" })).toBe("Cockpit: no window with a Cockpit tab is open to show this session.");
    expect(await message({ error: failure(3), stderr: "cockpit: not reached\n" })).toBe("Cockpit is not running.");
    expect(await message({ error: failure("ENOENT") })).toBe("Cockpit: its command line (cockpit) was not found.");
    expect(await message({ error: failure("SIGTERM", { killed: true }) })).toBe("Cockpit did not answer within 3 s.");
    expect(await message({ error: failure(1), stderr: "cockpit: unknown-session: no such session\n" })).toBe("Cockpit could not show this session (unknown-session).");
    expect(await message({ error: failure(2) })).toBe("Cockpit could not show this session.");
  });
});

describe("cockpitBinary", () => {
  it("prefers ~/.claude/bin/cockpit when it is an executable file, else cockpit on PATH", () => {
    const home = path.join(os.tmpdir(), "csm-home");
    const own = path.join(home, ".claude", "bin", "cockpit");
    expect(cockpitBinary(home, (f) => f === own)).toBe(own);
    expect(cockpitBinary(home, () => false)).toBe("cockpit");
    expect(cockpitBinary(dir)).toBe("cockpit"); // nothing installed in a fresh folder
    fs.mkdirSync(path.join(dir, ".claude", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "bin", "cockpit"), "", { mode: 0o644 });
    expect(cockpitBinary(dir)).toBe("cockpit"); // present but not executable
    fs.chmodSync(path.join(dir, ".claude", "bin", "cockpit"), 0o755);
    expect(cockpitBinary(dir)).toBe(path.join(dir, ".claude", "bin", "cockpit"));
  });
});

describe("focusIfCockpit", () => {
  it("leaves any other row to the caller's tab path", async () => {
    const focus = vi.fn();
    const warn = vi.fn();
    expect(await focusIfCockpit(claudeView(SID), { focus, warn, log: vi.fn() })).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("shows a cockpit row through the panel and reports a failure without any fallback", async () => {
    const hosted = mergeCockpitSessions([claudeView(SID)], snapshot([row()]), { now: NOW })[0];
    const { run, calls } = (() => {
      const calls: string[][] = [];
      const run: ExecFileLike = (_file, args, _options, callback) => {
        calls.push(args);
        callback(Object.assign(new Error("failed"), { code: 1 }), "", "cockpit: no-window: no window attached\n");
      };
      return { run, calls };
    })();
    const warn = vi.fn();
    const log = vi.fn();
    const handled = await focusIfCockpit(hosted, { focus: (sid) => focusCockpitSession(sid, run, "cockpit"), warn, log });
    expect(handled).toBe(true); // the caller stops: no tab index, no keystrokes, no Claude Code focus command
    expect(calls).toEqual([["focus", SID]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Cockpit: no window with a Cockpit tab is open to show this session.");
    expect(log.mock.calls[0][0]).toMatch(/^cockpit: focus 11111111 failed/);
  });

  it("stays quiet when the panel showed the session", async () => {
    const warn = vi.fn();
    expect(await focusIfCockpit({ host: "cockpit", sessionId: SID }, { focus: async () => ({ ok: true }), warn, log: vi.fn() })).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("cockpitSendRefusal", () => {
  it("refuses a message from the phone to a cockpit row and lets any other row through", () => {
    expect(cockpitSendRefusal({ host: "cockpit" })).toBe("this session runs in the Cockpit panel; send the message from there");
    expect(cockpitSendRefusal({})).toBeUndefined();
  });
});
