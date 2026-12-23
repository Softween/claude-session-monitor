import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CodexAccounts } from "../src/codexAccounts";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const TEAM = "team-1"; // both logins sit in one ChatGPT workspace

describe("CodexAccounts", () => {
  let root: string;
  const login = (home: string, user: string, email: string): void => {
    const claims = { email, "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: TEAM } };
    fs.mkdirSync(path.join(root, home), { recursive: true });
    fs.writeFileSync(path.join(root, home, "auth.json"), JSON.stringify({ tokens: { id_token: `${b64({})}.${b64(claims)}.sig`, account_id: TEAM } }));
  };
  const record = (id: string, first: unknown): { sessionId: string; transcriptPath: string } => {
    const transcriptPath = path.join(root, `${id}.jsonl`);
    fs.writeFileSync(transcriptPath, typeof first === "string" ? first : `${JSON.stringify(first)}\n{"type":"turn_context"}\n`);
    return { sessionId: id, transcriptPath };
  };
  const meta = (user?: string) => ({ type: "session_meta", payload: { base_instructions: "x".repeat(20_000), ...(user ? { creator_user_id: user, creator_account_id: TEAM } : {}) } });
  const read = async (a: CodexAccounts, views: Parameters<CodexAccounts["read"]>[0], nowMs = 0, homes: string[] = []) => Object.fromEntries(await a.read(views, homes, nowMs));
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "csm-codex-acct-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("names the user who created the session, also when both logins share a workspace and the other one is active", async () => {
    login(".codex", "user-ann", "ann@example.com");
    login(".codex-work", "user-bob", "bob@example.com");
    const views = [record("s1", meta("user-ann")), record("s2", meta("user-bob"))];
    const accounts = new CodexAccounts(root);
    expect(await read(accounts, views)).toEqual({ s1: "ann@example.com", s2: "bob@example.com" });
    login(".codex", "user-bob", "bob@example.com"); // claude-switch exchanged the two logins
    login(".codex-work", "user-ann", "ann@example.com");
    expect(await read(accounts, views, 10_000)).toEqual({ s1: "ann@example.com", s2: "bob@example.com" });
  });

  it("reads the login of a home outside the home folder's .codex* when it is named", async () => {
    login("elsewhere/cx", "user-ann", "ann@example.com");
    const views = [record("s1", meta("user-ann"))];
    expect(await read(new CodexAccounts(root), views)).toEqual({});
    expect(await read(new CodexAccounts(root), views, 0, [path.join(root, "elsewhere/cx")])).toEqual({ s1: "ann@example.com" });
  });

  it("leaves the account unknown instead of taking the active login", async () => {
    login(".codex", "user-ann", "ann@example.com");
    const views = [
      record("imported", meta()), // a conversation imported from Claude Code names no creator
      record("stranger", meta("user-eve")), // its login is not on this computer
      record("other-row", { type: "turn_context", payload: { creator_user_id: "user-ann" } }),
      record("broken", "{nope\n"),
      { sessionId: "no-file", transcriptPath: path.join(root, "gone.jsonl") },
      { sessionId: "no-path" },
    ];
    expect(await read(new CodexAccounts(root), views)).toEqual({});
  });

  it("reads a record's first row once it is complete, and never again", async () => {
    login(".codex", "user-ann", "ann@example.com");
    const accounts = new CodexAccounts(root);
    const view = record("s1", JSON.stringify(meta("user-ann"))); // no line end yet: still being written
    expect(await read(accounts, [view])).toEqual({});
    fs.appendFileSync(view.transcriptPath, "\n");
    expect(await read(accounts, [view])).toEqual({ s1: "ann@example.com" });
    fs.unlinkSync(view.transcriptPath);
    expect(await read(accounts, [view])).toEqual({ s1: "ann@example.com" });
  });

  it("looks for logins every 10 s and keeps the name of one that logged out", async () => {
    const accounts = new CodexAccounts(root);
    const views = [record("s1", meta("user-ann"))];
    expect(await read(accounts, views)).toEqual({});
    login(".codex", "user-ann", "ann@example.com");
    expect(await read(accounts, views, 9_999)).toEqual({});
    expect(await read(accounts, views, 10_000)).toEqual({ s1: "ann@example.com" });
    fs.unlinkSync(path.join(root, ".codex", "auth.json"));
    expect(await read(accounts, views, 20_000)).toEqual({ s1: "ann@example.com" });
  });
});
