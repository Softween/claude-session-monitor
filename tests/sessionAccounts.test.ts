import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionAccounts } from "../src/sessionAccounts";

describe("SessionAccounts", () => {
  let dir: string;
  const put = (name: string, data: unknown): void => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof data === "string" ? data : JSON.stringify(data));
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-owner-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("takes the running process's pin over the session's home account, the newest pin of a session", async () => {
    put("home/s1.json", { accountUuid: "home-1", at: 1 });
    put("home/s2.json", { accountUuid: "home-2", at: 1 });
    put("pinned/20.json", { sessionId: "s1", ownerUuid: "new", pinnedAt: 200 });
    put("pinned/100.json", { sessionId: "s1", ownerUuid: "old", pinnedAt: 100 });
    expect([...(await new SessionAccounts(dir).read(["s1", "s2", "s3"], 0))].sort()).toEqual([["s1", "new"], ["s2", "home-2"]]);
  });

  it("knows nothing without claude-switch, and skips malformed records and ids that are no file name", async () => {
    expect((await new SessionAccounts(path.join(dir, "none")).read(["s1"], 0)).size).toBe(0);
    put("secret.json", { accountUuid: "x" });
    put("home/s1.json", "{");
    put("pinned/1.json", { sessionId: 3, ownerUuid: "x" });
    put("pinned/2.json", "null");
    expect((await new SessionAccounts(dir).read(["s1", "../secret"], 0)).size).toBe(0);
  });

  it("reads again after 10 s", async () => {
    const accounts = new SessionAccounts(dir);
    put("home/s1.json", { accountUuid: "a" });
    expect((await accounts.read(["s1"], 0)).get("s1")).toBe("a");
    put("home/s1.json", { accountUuid: "b" });
    expect((await accounts.read(["s1"], 9_999)).get("s1")).toBe("a");
    expect((await accounts.read(["s1"], 10_000)).get("s1")).toBe("b");
  });
});
