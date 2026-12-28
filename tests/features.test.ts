import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
  tabListeners: [] as Array<(e: unknown) => void>,
  bridge: { running: true, held: () => ["s1"], onRows: [] as unknown[] },
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-features-test-home" };
});
vi.mock("vscode", () => {
  class TabInputWebview {
    constructor(public viewType: string) {}
  }
  const onDidChangeTabs = (l: (e: unknown) => void) => {
    rec.tabListeners.push(l);
    return { dispose() {} };
  };
  return {
    TabInputWebview,
    env: { remoteName: undefined },
    window: { tabGroups: { all: [], activeTabGroup: {}, onDidChangeTabs }, state: { focused: false } },
  };
});
// The bridge and the guard themselves have their own tests; here only what the feature makes of them (the loader hands out the guard).
vi.mock("../src/remoteBridge", async (orig) => ({
  ...(await orig<typeof import("../src/remoteBridge")>()),
  registerRemoteBridge: (ctx: { subscriptions: unknown[] }) => {
    ctx.subscriptions.push(rec.bridge);
    return { running: rec.bridge.running, held: rec.bridge.held, onRows: (rows: unknown) => rec.bridge.onRows.push(rows) };
  },
}));

import { TabInputWebview } from "vscode";
import type { AutomationGate } from "../src/automationGate";
import { ContinuityServer } from "../src/continuity";
import { continuityFeature } from "../src/features/continuity";
import { remoteFeature, type RemoteFeatureDeps } from "../src/features/remote";
import { restartGuardFeature } from "../src/features/restartGuard";
import { wakeFeature } from "../src/features/wake";
import { FEATURES, featureStatuses } from "../src/health";
import { FeatureRegistry, type Kernel, type SwitchableFeature } from "../src/kernel/features";
import { SessionTerminals } from "../src/kernel/sessionTerminals";
import { stageGuard } from "../src/safeStage";
import { TabWaker, type nodeProbes } from "../src/wakeTabs";

const probes = {
  liveSessions: () => [],
  parentPids: async () => undefined,
  idleMs: async () => undefined,
  limitStop: () => undefined,
} as unknown as ReturnType<typeof nodeProbes>;
const gate = { wakeGate: () => ({}) } as unknown as AutomationGate;
const idleMs = async (): Promise<undefined> => undefined;

/** The four features by their health file key, over one kernel whose switches a test flips. */
function build(over: Partial<{ ctx: object; host: object }> = {}) {
  const on = { claude: true, wake: true, continuity: true, restartGuard: true };
  const off = new Set<string>(); // what observer mode keeps off
  const kernel = {
    ctx: over.ctx ?? { subscriptions: [], workspaceState: { get: () => undefined, update: async () => {} } },
    host: over.host ?? { win: "test", version: "0.0.0", storage: undefined, restartGuard: () => ({ armed: () => true }) },
    config: { claudeEnabled: () => on.claude, wake: () => on.wake, continuity: () => on.continuity, restartGuard: () => on.restartGuard },
    allowed: (id: string) => !off.has(id),
    log: () => {},
  } as unknown as Kernel;
  const dir = path.join(os.homedir(), "monitor");
  const remoteDeps = { rows: () => [], terminals: new SessionTerminals(), register: () => {}, dirs: { monitorDir: dir, healthDir: path.join(dir, "health") }, autoResume: { row: () => null } } as unknown as RemoteFeatureDeps;
  const features = {
    remote: remoteFeature(kernel, remoteDeps),
    continuity: continuityFeature(kernel, { probes, machineIdleMs: idleMs, gate, tabSessions: { of: (tabs: unknown[]) => tabs.map(() => undefined) } as never, othersBusy: () => false }),
    wake: wakeFeature(kernel, { probes, gate, titleOf: () => undefined, yieldTo: () => false }),
    restartGuard: restartGuardFeature(kernel, { idleMs, register: () => {} }),
  };
  const enabled = () => Object.fromEntries(Object.entries(features).map(([key, f]) => [key, f.enabled()]));
  return { on, off, features, enabled };
}

describe("feature modules", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("follow their own switch and observer mode on every call", () => {
    const { on, off, enabled } = build();
    expect(enabled()).toEqual({ remote: false, continuity: true, wake: true, restartGuard: true }); // the bridge has no url and token
    on.wake = false;
    expect(enabled()).toMatchObject({ continuity: true, wake: false, restartGuard: true });
    on.wake = true;
    on.continuity = false;
    expect(enabled()).toMatchObject({ continuity: false, wake: true, restartGuard: true });
    on.continuity = true;
    on.restartGuard = false;
    expect(enabled()).toMatchObject({ continuity: true, wake: true, restartGuard: false });
    on.restartGuard = true;
    on.claude = false; // the guard also protects the window without the Claude provider
    expect(enabled()).toMatchObject({ continuity: false, wake: false, restartGuard: true });
    on.claude = true;
    for (const id of ["wake", "continuity", "restartGuard"]) {
      off.add(id);
      expect(enabled()).toEqual({ remote: false, continuity: true, wake: true, restartGuard: true, [id]: false }); // its own id only
      off.delete(id);
    }
  });

  it("carry the stage names the health file looks for", () => {
    for (const [key, feature] of Object.entries(build().features)) {
      expect(FEATURES[key].start).toBe(`${feature.name} start`);
      expect(feature.refresh ? [feature.name] : []).toEqual(FEATURES[key].stages);
    }
  });

  it("answer as idle until they start", () => {
    const { remote, continuity, wake, restartGuard } = build().features;
    expect([remote.held(), continuity.pending(), wake.busy(), wake.runNow(), restartGuard.armed()]).toEqual([undefined, false, false, undefined, false]);
  });

  it("hand the running part's state, rows and dispose through once started", async () => {
    const { remote, continuity, wake, restartGuard } = build().features;
    for (const f of [remote, continuity, wake, restartGuard]) f.start?.("activation");
    expect([remote.enabled(), remote.held(), restartGuard.armed()]).toEqual([true, ["s1"], true]);
    void remote.refresh?.({ shared: [] });
    expect(rec.bridge.onRows).toEqual([[]]);

    expect([wake.busy(), continuity.pending()]).toEqual([false, false]);
    vi.spyOn(TabWaker.prototype, "isBusy").mockReturnValue(true);
    vi.spyOn(ContinuityServer.prototype, "pending").mockReturnValue(true);
    expect([wake.busy(), continuity.pending()]).toEqual([true, true]);
    expect(await wake.runNow()).toMatchObject({ woken: 0 });

    const closed = vi.spyOn(TabWaker.prototype, "tabClosed");
    rec.tabListeners.at(-1)?.({ closed: [{ label: "a file" }, { label: "Fix the bug", input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") }] });
    expect(closed.mock.calls).toEqual([["Fix the bug"]]);

    const gone = [vi.spyOn(TabWaker.prototype, "dispose"), vi.spyOn(ContinuityServer.prototype, "dispose")];
    void wake.dispose?.();
    void continuity.dispose?.();
    expect(gone.map((d) => d.mock.calls.length)).toEqual([1, 1]);
  });

  it("report a failed start as their own error and leave the others running", () => {
    const broken = (what: string) => ({ get [what](): never { throw new Error(`no ${what}`); } });
    const failing = {
      ...build({ ctx: broken("subscriptions") }).features,
      continuity: build({ host: broken("storage") }).features.continuity,
      restartGuard: build({ host: broken("restartGuard") }).features.restartGuard,
    };
    const missing = { remote: "subscriptions", continuity: "storage", wake: "subscriptions", restartGuard: "restartGuard" };
    for (const key of Object.keys(failing) as Array<keyof typeof failing>) {
      const stages = stageGuard(() => {}, () => 1000);
      const registry = new FeatureRegistry<{ shared: [] }>(stages);
      const feature: SwitchableFeature<{ shared: [] }> = failing[key];
      const calls: string[] = [];
      const handle = registry.register(feature);
      registry.register({ name: "sessions", refresh: () => void calls.push("sessions") });
      handle.start();
      expect([...stages.counts().keys()]).toEqual([`${feature.name} start: Error: no ${missing[key]}`]);
      registry.refresh({ shared: [] });
      expect(calls).toEqual(["sessions"]);
      const statuses = featureStatuses(Object.fromEntries(Object.keys(failing).map((k) => [k, true])), stages.lastFailures(), 100_000);
      expect(Object.entries(statuses).filter(([, status]) => status === "error").map(([name]) => name)).toEqual([key]);
    }
  });
});
