import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-session-list-test-home" }; // never created
});
vi.mock("vscode", () => ({ window: { tabGroups: { all: [] } } }));

import { Dismissals } from "../src/dismissals";
import { sessionList, type SessionListDeps } from "../src/features/sessions";
import { BusyClock } from "../src/health";
import type { Kernel } from "../src/kernel/features";
import { MachineLink, type Peers } from "../src/machines";
import type { SessionView } from "../src/providers/types";
import { stageGuard } from "../src/safeStage";
import { SessionAccounts } from "../src/sessionAccounts";
import { SessionCollector } from "../src/sessionCollector";

const live = (id: string): SessionView => ({ key: `claude:${id}`, provider: "claude", sessionId: id, title: id, bucket: "working", lastActivityMs: 1 }) as unknown as SessionView;

/** The session list of one window; `on.found` is what the collector finds (an error: it throws), `on.at` closes the window during that step. */
function build() {
  const on = { found: ["one"] as string[] | Error, observer: false, at: "" };
  const lines: string[] = [];
  const calls: string[] = [];
  let closed = false;
  const step = <T>(name: string, result: T): T => {
    calls.push(name);
    closed ||= on.at === name;
    return result;
  };
  vi.spyOn(SessionCollector.prototype, "collect").mockImplementation(async () => {
    if (on.found instanceof Error) throw on.found;
    return step("collect", on.found.map(live));
  });
  vi.spyOn(SessionAccounts.prototype, "read").mockImplementation(async () => step("accounts", new Map()));
  vi.spyOn(MachineLink.prototype, "read").mockImplementation(async () => step("read peers", { own: "rack", others: ["desk"], names: new Map(), views: [], listed: new Set(), note: "" } satisfies Peers));
  vi.spyOn(MachineLink.prototype, "write").mockImplementation(async (views) => step(`write ${views.map((v) => v.sessionId).join()}`, undefined));
  const dismissals = new Dismissals({ get: (_key: string, fallback: unknown) => fallback, update: async () => {} } as never);
  vi.spyOn(dismissals, "list").mockImplementation((views) => step("dismissals", views));
  const kernel = {
    host: { workspaceCwd: () => undefined, configuration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
    config: { claudeEnabled: () => true, codexEnabled: () => false, enabledProviders: () => ["claude"], continuity: () => false },
    allowed: () => !on.observer,
    log: (line: string) => void lines.push(line),
  } as unknown as Kernel;
  const sessions = sessionList(kernel, {
    stages: stageGuard(() => {}),
    accounts: { file: { accounts: [] } },
    terminals: { resumed: { livePids: () => new Map() } },
    dismissals,
    tabSessions: { of: (tabs: unknown[]) => tabs.map(() => undefined) },
    recent: () => [],
    workspaceOnly: () => false,
    openElsewhere: () => new Set(),
    attached: () => true,
    openTabsChanged: () => {},
    worksOn: () => [],
  } as unknown as SessionListDeps);
  const collect = () => sessions.collect({ now: Date.now() / 1000, clock: new BusyClock(), disposed: () => closed });
  return { on, lines, calls, sessions, collect };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("hands this Mac's sessions to the other Macs, except in observer mode", async () => {
  const { on, calls, collect } = build();
  expect((await collect())?.shown.map((v) => v.sessionId)).toEqual(["one"]);
  expect(calls).toEqual(["collect", "dismissals", "accounts", "read peers", "write one"]);
  calls.length = 0;
  on.observer = true;
  expect((await collect())?.shown.map((v) => v.sessionId)).toEqual(["one"]);
  expect(calls).toEqual(["collect", "dismissals", "accounts", "read peers"]);
});

it.each([
  ["collect", ["collect"], []],
  ["accounts", ["collect", "dismissals", "accounts"], []],
  ["read peers", ["collect", "dismissals", "accounts", "read peers"], ["one"]],
])("a window that closes during '%s' goes no further and writes nothing", async (at, steps, rows) => {
  const { on, calls, lines, sessions, collect } = build();
  on.at = at;
  expect(await collect()).toBeUndefined();
  expect(calls).toEqual(steps);
  expect(sessions.rows().map((v) => v.sessionId)).toEqual(rows);
  expect(lines).toEqual([]);
});

it("a failed collection does not read as sessions that are gone; a successful one without them does", async () => {
  const { on, lines, collect } = build();
  const gone = (): string[] => lines.filter((line) => line.includes("gone within"));
  const six = ["a", "b", "c", "d", "e", "f"];
  on.found = six;
  await collect();
  on.found = new Error("unreadable");
  await collect();
  expect(gone()).toEqual([]);
  on.found = six;
  await collect();
  on.found = [];
  await collect();
  expect(gone()).toEqual([expect.stringContaining("6 live sessions gone within 60 s")]);
});
