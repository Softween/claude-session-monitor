import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient, type CodexRefreshOptions } from "../src/providers/codex";

const THREAD = { id: "t1", cwd: "/repo", createdAt: 0, updatedAt: 0, status: { type: "idle" }, preview: "hi", source: "cli" };

/** A client whose RPC calls are answered here; `hooks` answers hooks/list, `threads` thread/list. */
function clientWith(hooks: () => Promise<unknown>, threads: unknown[] = [THREAD]): { client: CodexAppServerClient; asked: () => number } {
  const client = new CodexAppServerClient("codex-not-started");
  const request = vi
    .spyOn(client as unknown as { request(method: string): Promise<unknown> }, "request")
    .mockImplementation((method) => (method === "hooks/list" ? hooks() : Promise.resolve(method === "thread/list" ? { data: threads } : null)));
  return { client, asked: () => request.mock.calls.filter(([method]) => method === "hooks/list").length };
}

const EVENTS = ["sessionStart", "userPromptSubmit", "stop", "permissionRequest", "sessionEnd"];
const trusted = { data: [{ hooks: EVENTS.map((eventName) => ({ eventName, command: "python3 ~/.codex/session-monitor/hook.py", enabled: true, trustStatus: "trusted" })) }] };
const at = (now: number, more: Partial<CodexRefreshOptions> = {}): CodexRefreshOptions => ({ now, maxAgeSec: 3600, hideEndedOlderThanSec: 60, showEnded: false, ...more });

describe("hooks/list cadence", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks once in 5 minutes, not on every poll", async () => {
    const { client, asked } = clientWith(() => Promise.resolve(trusted));
    for (let now = 0; now < 300; now += 5) expect((await client.refresh(at(now))).health).toMatchObject({ state: "ready", updatedAt: now });
    expect(asked()).toBe(1);
    await client.refresh(at(300));
    expect(asked()).toBe(2);
  });

  it("shows hooks that became ready at the next question", async () => {
    let answer: unknown = { data: [] };
    const { client, asked } = clientWith(() => Promise.resolve(answer));
    expect((await client.refresh(at(0))).health.state).toBe("setup-required");
    answer = trusted;
    expect((await client.refresh(at(295))).health.state).toBe("setup-required");
    expect((await client.refresh(at(300))).health.state).toBe("ready");
    expect(asked()).toBe(2);
  });

  it("asks at once for a forced refresh and for another folder", async () => {
    const { client, asked } = clientWith(() => Promise.resolve(trusted));
    await client.refresh(at(0));
    await client.refresh(at(5, { checkHooks: true }));
    expect(asked()).toBe(2);
    await client.refresh(at(10, { workspaceCwd: "/repo" }));
    expect(asked()).toBe(3);
  });

  it("keeps the last answer when a later request fails, and waits a minute before the next", async () => {
    let fail = false;
    const { client, asked } = clientWith(() => (fail ? Promise.reject(new Error("hooks/list timed out")) : Promise.resolve(trusted)));
    await client.refresh(at(0));
    fail = true;
    expect((await client.refresh(at(300))).health.state).toBe("ready");
    await client.refresh(at(355));
    expect(asked()).toBe(2);
    await client.refresh(at(360));
    expect(asked()).toBe(3);
  });

  it("gives no setup hint where Codex has no conversation", async () => {
    const missing = () => Promise.resolve({ data: [] });
    expect((await clientWith(missing, []).client.refresh(at(0))).health.state).toBe("ready");
    expect((await clientWith(missing).client.refresh(at(0))).health.state).toBe("setup-required");
  });
});
