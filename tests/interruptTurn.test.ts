import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteCommands } from "../src/features/remoteCommands";
import { interruptTurn, type InterruptDeps } from "../src/interruptTurn";
import { turnEvidence } from "../src/peerTranscript";
import { buildContent, type PeerSendResult, type SendOptions } from "../src/peerSend";
import { FLEET_STOP } from "../src/remoteInput";

vi.mock("vscode", () => ({}));

const now = Date.parse("2026-12-28T11:00:15.971Z");
const start = "Mon Dec 28 11:00:07 2026";
const parentStart = "Mon Dec 28 10:59:11 2026";
const claude = "11661 100 100 " + parentStart + " claude";
const view = { pid: 11661, sessionId: "sid" };
const stopped = { ok: true, message: "turn stopped" };
const sent = { ok: true, message: "turn interrupted; message delivered" };
const delayed = { ok: true, message: "stop delivered; the turn ends when the running command ends" };
let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-interrupt-"));
  file = path.join(dir, "sid.jsonl");
  fs.writeFileSync(file, "");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function append(line: unknown, to = file) {
  fs.appendFileSync(to, JSON.stringify(line) + "\n");
}

function use(id = "a", command = "./slow.sh", at = now - 8044, messageId = "msg", background = false) {
  const input = { command, run_in_background: background };
  const content = [{ type: "tool_use", name: "Bash", id, input }];
  return { type: "assistant", timestamp: new Date(at).toISOString(), message: { id: messageId, content } };
}

function result(id: string, at = now + 200, toolUseResult?: object) {
  return { type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id }] }, toolUseResult };
}

function shell(pid = 12000, command = "./slow.sh", stamp = start) {
  return [pid, 11661, pid, stamp, "/bin/zsh -c source /home/u/.claude/shell-snapshots/s.sh && eval", command, "< /dev/null && pwd -P >| /tmp/cwd"].join(" ");
}

function fake(initial = "busy") {
  const state = { now, status: initial, rows: [claude, shell()], sessionId: "sid", queues: true, hook: true };
  const ac = new AbortController();
  const kill = vi.fn();
  const ps = vi.fn(async (_args: string[]) => state.rows.join("\n"));
  const sleep = vi.fn(async (ms: number) => { state.now += ms; });
  const send = vi.fn(async (opts: SendOptions): Promise<PeerSendResult> => {
    const timestamp = new Date(state.now).toISOString();
    if (state.queues) append({ type: "queue-operation", operation: "enqueue", timestamp, content: buildContent(opts.text, opts.name!) });
    return { ok: true, ...view, status: initial, procStart: parentStart, msgId: "mine", socket: "uds", rawResponse: "", confirmed: "inbox-accepted" };
  });
  const deps: InterruptDeps = {
    send, kill, ps, sleep, now: () => state.now, locate: () => file, hookStops: () => state.hook,
    record: () => ({ ...view, status: state.status, sessionId: state.sessionId, procStart: parentStart }),
  };
  const run = (text?: string, deadline = now + 60_000) => interruptTurn(view, text, ac.signal, deadline, deps);
  return { state, ac, kill, ps, sleep, send, run };
}

describe("open foreground calls", () => {
  it("keeps one assistant message across lines and drops background, answered and post-cutoff calls", () => {
    fs.writeFileSync(file, "x".repeat(1024 * 1024) + "\n");
    append(use("unanswered", "old", now - 20_000, "old"));
    append(use("first"));
    append(use("second", "two", now));
    append(use("finished", "done", now, "finished"));
    append(result("finished"));
    append(use("bg", "other", now, "bg", true));
    append(use("new", "reply", now + 1, "new"));
    fs.appendFileSync(file, '{"partial":');
    expect(turnEvidence(file, now).calls.map((c) => c.commands)).toEqual([["./slow.sh"], ["two"]]);
  });

  it("uses the whole second of the first open call and skips an earlier background sibling", async () => {
    const f = fake();
    append(use());
    f.state.rows.push(shell(12001, "./slow.sh", "Mon Dec 28 11:00:06 2026"));
    f.kill.mockImplementation(() => { f.state.status = "shell"; });
    expect(await f.run()).toEqual(stopped);
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
    expect(f.ps.mock.calls[0][0]).toEqual(["-axwwo", "pid=,ppid=,pgid=,lstart=,command="]);
    expect(f.ps.mock.calls[1][0]).toContain("11661,12000");
  });

  it.each([
    ["of the same message", (to: string) => [use("bg", "./server.sh", now - 8044, "msg", true)].forEach((l) => append(l, to)), ""],
    ["of a later message", (to: string) => [use("bg", "./server.sh", now - 2000, "later", true)].forEach((l) => append(l, to)), ""],
    ["moved there on a timeout", (to: string) => [use("bg", "./server.sh", now - 9000, "before"), result("bg", now - 7000, { backgroundTaskId: "b1" })].forEach((l) => append(l, to)), ""],
    ["of the main turn, cut off by a tail whose first line is dated too early", (to: string) => [{ type: "user", pad: "x".repeat(1024 * 1024) }, result("late", now - 9000)].forEach((l) => append(l, to)), ""],
    ...["Agent", "Workflow", "Skill", "SendMessage"].map((name): [string, (to: string) => void, string] => [`of a subagent that ${name} started or woke`, (to: string) => [{ type: "assistant", timestamp: new Date(now - 9000).toISOString(), message: { id: "before", content: [{ type: "tool_use", name, id: "agent", input: {} }] } }, result("agent", now - 8900)].forEach((l) => append(l, to)), ""]),
    ["of a subagent whose file does not name it yet", (to: string) => append(result("earlier", now - 1800_000), to), "sid/subagents"],
    ["of a subagent", (to: string) => [use("bg", "./server.sh", now - 7000, "agent", true), result("bg", now - 6000)].forEach((l) => append(l, to)), "sid/subagents"],
  ])("does not take a background command %s for the foreground one", async (_name, write, sub) => {
    const f = fake();
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const to = sub ? path.join(dir, sub, "agent-1.jsonl") : file;
    write(to);
    if (sub) fs.utimesSync(to, new Date(now), new Date(now));
    append(use());
    f.state.rows = [claude, shell(12001, "./server.sh")];
    expect(await f.run()).toEqual(delayed);
    expect(f.kill).not.toHaveBeenCalled();
  });

  it("accepts a single shell even when a hook wrapped the input beyond recognition", async () => {
    const f = fake();
    append(use());
    f.state.rows = [claude, shell(12000, "decode b64 | bash")];
    f.kill.mockImplementation(() => { f.state.status = "idle"; });
    expect(await f.run()).toEqual(stopped);
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
  });

  it("takes no background command whose line arrives while ps runs", async () => {
    const f = fake();
    append(use());
    f.ps.mockImplementationOnce(async () => {
      append(use("bg", "./server.sh", now - 8044, "msg", true));
      return [claude, shell(12001, "./server.sh")].join("\n");
    });
    f.state.rows = [claude, shell(12001, "./server.sh")];
    expect(await f.run()).toEqual(delayed);
    expect(f.kill).not.toHaveBeenCalled();
  });

  it("reads a very long first line in no time", async () => {
    const f = fake();
    append(use());
    f.state.rows = [claude, shell(), shell(12001, "'source " + "/.claude/".repeat(20_000))];
    const began = performance.now();
    await f.run("text");
    expect(performance.now() - began).toBeLessThan(2000);
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
  });

  it("after the first signal takes only a shell with the whole command", async () => {
    const f = fake();
    append(use());
    f.kill.mockImplementation(() => { f.state.rows = [claude, shell(12001, "./agent-job.sh", "Mon Dec 28 11:00:16 2026")]; });
    expect(await f.run()).toEqual(delayed);
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
  });

  it.each([
    ["'source /home/u/.claude/bin/own-job.sh pytest\\012./slow.sh --all | rtk grep x'", 1],
    ["'./slow.sh --all | grep x'", 1],
    ["'source ./venv/bin/activate\\012./slow.sh --all | grep x'", 0],
    ["'source /home/u/.claude/bin/own-job.sh pytest\\012cat ./slow.sh --all | grep x'", 0],
    ["'source /home/u/.claude/bin/own-job.sh pytest\\012rtk ./slow.sh --all | grep x'", 1],
    ["'source /home/u/.claude/env.sh; rm -rf build\\012./slow.sh --all | grep x'", 0],
    ["'./slow.sh --all | grep rtk x'", 0],
  ])("knows a command by what our hooks leave of it while a subagent is active (%s)", async (command, kills) => {
    const f = fake();
    append(use("a", "./slow.sh --all | grep x"));
    fs.mkdirSync(path.join(dir, "sid/subagents"), { recursive: true });
    append(result("earlier", now - 1000), path.join(dir, "sid/subagents/agent-1.jsonl"));
    fs.utimesSync(path.join(dir, "sid/subagents/agent-1.jsonl"), new Date(now), new Date(now));
    f.state.rows = [claude, shell(12000, command)];
    await f.run();
    expect(f.kill).toHaveBeenCalledTimes(kills);
  });

  it("requires the whole command with two candidates and recognizes rewritten input, redirection inside eval and octal escapes", async () => {
    const f = fake();
    append(use());
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "source own-job.sh; rtk echo \"READY\"" } } });
    append({ type: "attachment", attachment: { type: "hook_success", toolUseID: "a", stdout } });
    const rewritten = shell(12001, "source own-job.sh; rtk echo \\042READY\\042 < /dev/null").replace(" < /dev/null &&", " &&");
    f.state.rows = [claude, shell(12002, "./slow.sh && other"), rewritten];
    f.kill.mockImplementation(() => { f.state.status = "idle"; });
    expect(await f.run()).toEqual(stopped);
    expect(f.kill.mock.calls).toEqual([[-12001, "SIGTERM"]]);
  });

  it("requires the whole command while a nested subagent has an open Bash call, even after cutoff", async () => {
    const f = fake();
    append(use());
    const nested = path.join(dir, "sid/subagents/x/y");
    fs.mkdirSync(nested, { recursive: true });
    const agent = path.join(nested, "agent-12.jsonl");
    append(use("agent", "other", now + 1), agent);
    fs.utimesSync(agent, new Date(now), new Date(now));
    for (const command of ["other", "cat ./slow.sh"]) {
      f.state.now = now;
      f.state.rows = [claude, shell(12001, command)];
      expect(await f.run()).toEqual(delayed);
    }
    expect(f.kill).not.toHaveBeenCalled();
    f.state.now = now;
    f.state.rows = [claude, shell(12000, "./slow.sh")];
    f.kill.mockImplementation(() => { f.state.status = "idle"; });
    expect(await f.run()).toEqual(stopped);
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
  });

  it.each([
    [claude, shell(), shell(12001)],
    [claude, shell().replace("12000 11661", "12000 33")],
    [claude, shell().replace("11661 12000", "11661 33")],
    [claude, shell(100)],
    [claude, shell().replace("shell-snapshots", "scripts")],
    [claude.replace("10:59:11", "10:59:12"), shell()],
    [shell()],
  ].map((rows) => ({ rows })))("does nothing with an ambiguous or unsafe process table %#", async ({ rows }) => {
    const f = fake();
    append(use());
    f.state.rows = rows;
    expect(await f.run()).toEqual(delayed);
    expect(f.kill).not.toHaveBeenCalled();
  });

  it.each([
    shell(12001), shell().replace("11661", "33"), shell().replace("11661 12000", "11661 33"),
    shell(12000, "./slow.sh", "Mon Dec 28 11:00:08 2026"), "",
  ])("rechecks identity just before SIGTERM (%s)", async (changed) => {
    const f = fake();
    append(use());
    f.ps.mockImplementation(async (args) => [claude, args.includes("-p") ? changed : shell()].join("\n"));
    expect(await f.run()).toEqual(delayed);
    expect(f.kill).not.toHaveBeenCalled();
  });
});

describe("interrupt", () => {
  it("sends the stop once with priority now, then follows sequential shells without signalling twice", async () => {
    const f = fake();
    append(use());
    append(use("b", "next"));
    f.sleep.mockImplementation(async (ms) => {
      f.state.now += ms;
      if (f.state.now === now + 1000) {
        append(result("a"));
        f.state.rows = [claude, shell(12001, "next", "Mon Dec 28 11:00:16 2026")];
      }
      if (f.state.now === now + 1500) f.state.status = "idle";
    });
    expect(await f.run()).toEqual(stopped);
    expect(f.send).toHaveBeenCalledExactlyOnceWith({
      ...view, text: FLEET_STOP, priority: "now", name: "agent-fleet", requireBusy: true, timeoutMs: 5000, signal: f.ac.signal,
    });
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"], [-12001, "SIGTERM"]]);
    expect(f.sleep).toHaveBeenCalledTimes(3);
  });

  it("reads the stop in the transcript while a background subagent keeps the session busy", async () => {
    const f = fake();
    const line = (at: number) => ({ type: "system", subtype: "informational", timestamp: new Date(at).toISOString(), content: "Operation stopped by hook: Turn stopped from Agent Fleet" });
    append(line(now - 60_000));
    append(use());
    f.kill.mockImplementation(() => { append(result("a")); append(line(now + 300)); });
    expect(await f.run()).toEqual(stopped);
    expect(f.state.now).toBeLessThan(now + 1000);
  });

  it("waits for the cut message's own origin.msg_id and never targets the answer", async () => {
    const f = fake();
    append(use());
    append({ origin: { msg_id: "other" }, content: "mine" });
    f.kill.mockImplementation(() => {
      append(result("a"));
      append({ origin: { msg_id: "mine" } });
      append(use("reply", "another", now + 1, "new"));
      f.state.rows = [claude, shell(12001, "another")];
    });
    expect(await f.run("  check\r\nthis ")).toEqual(sent);
    expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ text: "check this", requireBusy: false, priority: "now" }));
    expect(f.kill.mock.calls).toEqual([[-12000, "SIGTERM"]]);
  });

  it("delivers text on idle without interrupting the new turn or a stale tool call", async () => {
    const f = fake("idle");
    append(use());
    f.sleep.mockImplementation(async (ms) => {
      f.state.now += ms;
      f.state.status = "busy";
      if (f.state.now >= now + 1000) append({ origin: { msg_id: "mine" } });
    });
    expect(await f.run("hello")).toEqual(sent);
    expect(f.ps).not.toHaveBeenCalled();
  });

  it("kills nothing until the session queued this message, and says the turn did not stop when it never did", async () => {
    const f = fake();
    f.state.queues = false;
    append({ type: "queue-operation", operation: "enqueue", timestamp: new Date(now - 1).toISOString(), content: buildContent(FLEET_STOP, "agent-fleet") });
    append(use());
    expect(await f.run()).toEqual({ ok: false, message: "the turn did not stop within 15 s" });
    f.state.now = now;
    expect(await f.run("text")).toEqual({ ok: true, message: "delivered via inbox (pending in the session)" });
    expect(f.ps).not.toHaveBeenCalled();
    expect(f.kill).not.toHaveBeenCalled();
  });

  it("sends no stop that an older hook would hand to the model, but still cuts with a message", async () => {
    const f = fake();
    f.state.hook = false;
    expect(await f.run()).toEqual({ ok: false, message: "turn could not be stopped: hook.py on this Mac is out of date" });
    expect(f.send).not.toHaveBeenCalled();
    append({ origin: { msg_id: "mine" } });
    expect(await f.run("text")).toEqual(sent);
  });

  it("waits 15 seconds, then distinguishes an open call from an unconfirmed stop or send", async () => {
    const f = fake();
    append(use("reply", "new", now + 1));
    expect(await f.run()).toEqual({ ok: false, message: "the turn did not stop within 15 s" });
    expect(f.state.now).toBe(now + 15_000);
    expect(f.ps).not.toHaveBeenCalled();
    expect(await fake().run("text")).toEqual({ ok: true, message: "delivered via inbox (pending in the session)" });
    append(use());
    const cut = fake();
    expect(await cut.run("text")).toEqual({ ok: true, message: "message delivered; it is read when the running command ends" });
    expect(cut.kill).toHaveBeenCalledTimes(1);
  });

  it("does not start late or act after cancellation during the identity check", async () => {
    const f = fake();
    append(use());
    const timeout = { ok: false, message: "timed out" };
    expect(await f.run("hello", now + 9999)).toEqual(timeout);
    expect(f.send).not.toHaveBeenCalled();
    f.ps.mockImplementation(async (args) => {
      if (args.includes("-p")) f.ac.abort();
      return f.state.rows.join("\n");
    });
    expect(await f.run()).toEqual(timeout);
    expect(f.kill).not.toHaveBeenCalled();
    expect(f.sleep).not.toHaveBeenCalled();
  });

  it.each(["different session", "tool result", "deadline"])("rechecks the turn during a slow process lookup (%s)", async (change) => {
    const f = fake();
    append(use());
    f.ps.mockImplementation(async (args) => {
      if (change === "different session" && args.includes("-p")) f.state.sessionId = "other";
      if (change === "tool result") append(result("a"));
      if (change === "deadline") f.state.now = now + 15_000;
      return f.state.rows.join("\n");
    });
    await f.run();
    expect(f.kill).not.toHaveBeenCalled();
  });

  it("uses the send completion time as cutoff and only signals calls already in the transcript by then", async () => {
    const f = fake();
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (opts) => {
      f.state.now += 400;
      append(use("during-send", "./slow.sh", f.state.now));
      f.state.rows = [claude, shell(12000, "wrapped", "Mon Dec 28 11:00:16 2026")];
      return send(opts);
    });
    f.kill.mockImplementation(() => { f.state.status = "idle"; });
    expect(await f.run()).toEqual(stopped);
    expect(f.kill).toHaveBeenCalledTimes(1);
  });

  it("passes inbox failures and idle refusal through with the contracted wording", async () => {
    const f = fake();
    f.send.mockResolvedValueOnce({ ok: false, code: "idle", error: "the session is not working" });
    expect(await f.run()).toEqual({ ok: false, message: "the session is not working" });
    f.send.mockResolvedValueOnce({ ok: false, code: "auth", error: "no key" });
    expect(await f.run()).toEqual({ ok: false, message: "turn could not be stopped: no key" });
    expect(f.ps).not.toHaveBeenCalled();
  });

  it("uses the inbox input checks before doing anything", async () => {
    const f = fake();
    for (const text of ["!pwd", " /command", "#remember", "a\tb", " \n ", "x".repeat(2001), " [fleet-stop]\n"]) {
      expect(await f.run(text)).toEqual({ ok: false, message: "not delivered via inbox: rejected input" });
    }
    expect(f.send).not.toHaveBeenCalled();
  });

  it("checks the local row, provider and Cockpit before any delivery path", async () => {
    const rows = [{ sessionId: "codex", provider: "codex" }, { sessionId: "hosted", provider: "claude", host: "cockpit" }];
    const execute = remoteCommands({} as never, { rows: () => rows } as never, {} as never, {} as never);
    const run = (sessionId: string) => execute({ id: "1", type: "interrupt", sessionId }, new AbortController().signal, now + 60_000);
    expect(await run("missing")).toEqual({ ok: false, message: "session not found" });
    expect(await run("codex")).toEqual({ ok: false, message: "interrupt is supported for Claude sessions only" });
    expect(await run("hosted")).toEqual({ ok: false, message: "this session runs in the Cockpit panel; send the message from there" });
  });
});
