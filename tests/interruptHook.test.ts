import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectSessions, parseTranscriptTail } from "../src/core";
import { FLEET_STOP } from "../src/interruptTurn";
import { buildContent } from "../src/peerSend";
import { buildSnapshot } from "../src/remote";

const envelope = buildContent(FLEET_STOP, "agent-fleet");
const reason = "Turn stopped from Agent Fleet";
const decision = { continue: false, stopReason: reason };
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-stop-"));
  fs.writeFileSync(path.join(dir, "ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(prompt: string, provider = "claude", event = "UserPromptSubmit") {
  const result = spawnSync("python3", ["scripts/hook.py", event], {
    env: { ...process.env, HOME: dir, PATH: dir + path.delimiter + process.env.PATH },
    input: JSON.stringify({ session_id: "sid", provider, prompt }),
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout;
}

function record(provider = "claude") {
  return JSON.parse(fs.readFileSync(path.join(dir, "." + provider, "session-monitor", "sid.json"), "utf8"));
}

describe("Agent Fleet stop hook", () => {
  it.each([envelope, buildContent(FLEET_STOP, "agent-fleet", "bypass"), envelope.replace(" from-name", ' from-mode="prompting" from-name')])(
    "stops exactly the Claude message %s and records idle without a prompt", (prompt) => {
      const lines = run(prompt).split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe("");
      expect(JSON.parse(lines[0])).toEqual(decision);
      expect(record()).toMatchObject({ state: "idle", event: "UserPromptSubmit" });
      expect(record()).not.toHaveProperty("prompt");
    },
  );

  it("still prints the decision when the monitor directory cannot be created", () => {
    fs.writeFileSync(path.join(dir, ".claude"), "file");
    expect(JSON.parse(run(envelope))).toEqual(decision);
  });

  it.each([
    FLEET_STOP,
    buildContent(FLEET_STOP, "other"),
    buildContent(FLEET_STOP + " please", "agent-fleet"),
    envelope + "\nmore",
    "extra " + envelope,
    envelope.replace("from-name", "other-from-name"),
    envelope.replace(" from-name", ' from-name="someone" from-name'),
  ])("leaves a normal Claude prompt alone (%s)", (prompt) => {
    expect(run(prompt)).toBe("");
    expect(record()).toMatchObject({ state: "working", prompt });
  });

  it("never decides for Codex or a different event", () => {
    expect(run(envelope, "codex")).toBe("");
    expect(record("codex").state).toBe("working");
    expect(run(envelope, "claude", "Notification")).toBe("");
  });
});

it("shows Your turn after the stop even when the hook record predates the last transcript lines", () => {
  // A-ups-135911, transcript tail captured by the spike before the next BRAVO message.
  const file = path.join(dir, "sid.jsonl");
  const timestamp = (ms: number) => "2026-12-28T11:00:16." + ms + "Z";
  const stopped = "Operation stopped by hook: " + reason;
  const lines = [
    { type: "user", timestamp: timestamp(264), message: { content: [{ type: "tool_result", is_error: true, content: "Exit code 144" }] } },
    { type: "user", timestamp: timestamp(279), message: { content: "Another Claude session sent a message:\n" + envelope } },
    { type: "user", timestamp: timestamp(404), message: { content: stopped } },
    { type: "system", subtype: "informational", timestamp: timestamp(404), content: stopped },
  ];
  fs.writeFileSync(file, lines.slice(0, -1).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const ts = Date.parse(timestamp(350)) / 1000;
  const hook = { session_id: "sid", state: "idle", event: "UserPromptSubmit", ts, transcript_path: file };
  const read = () => collectSessions({ now: ts + 1, hookStatuses: new Map([["sid", hook]]), effortSettings: {} });
  expect(read()[0].bucket).toBe("working"); // just those words from a user cannot stop a turn
  fs.appendFileSync(file, JSON.stringify(lines.at(-1)) + "\n");
  const rows = read();
  expect(rows[0]).toMatchObject({ bucket: "attention", sub: "your turn" });
  const machine = { cpuPct: null, memFreeMb: null, memTotalMb: null, pressure: null, sessions: 1 };
  const body = buildSnapshot({ host: "mac", rows, accounts: [], machine });
  expect(body.sessions[0]).toMatchObject({ bucket: "yourTurn", waitReason: "idle" });
  const previous = parseTranscriptTail(file);
  expect(previous.openTurn).toBe(false);
  fs.appendFileSync(file, JSON.stringify({ type: "user", timestamp: timestamp(999), message: { content: "next" } }) + "\n");
  expect(parseTranscriptTail(file, previous).openTurn).toBe(true);
});
