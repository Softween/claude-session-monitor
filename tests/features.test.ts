import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-features-test-home" };
});
vi.mock("vscode", () => {
  const listen = () => ({ dispose() {} });
  return {
    commands: { registerCommand: listen, executeCommand: () => Promise.resolve(undefined) },
    debug: { registerDebugAdapterDescriptorFactory: listen, onDidStartDebugSession: listen, onDidTerminateDebugSession: listen },
    env: { remoteName: undefined },
    window: { tabGroups: { all: [], activeTabGroup: {}, onDidChangeTabs: listen }, state: { focused: false } },
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, inspect: () => undefined }) },
  };
});

import type { AutomationGate } from "../src/automationGate";
import { continuityFeature } from "../src/features/continuity";
import { remoteFeature, type RemoteFeatureDeps } from "../src/features/remote";
import { restartGuardFeature } from "../src/features/restartGuard";
import { wakeFeature } from "../src/features/wake";
import { FEATURES, featureStatuses } from "../src/health";
import { FeatureRegistry, type Kernel, type SwitchableFeature } from "../src/kernel/features";
import { stageGuard } from "../src/safeStage";
import type { nodeProbes } from "../src/wakeTabs";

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
    host: over.host ?? { win: "test", version: "0.0.0", storage: undefined },
    config: { claudeEnabled: () => on.claude, wake: () => on.wake, continuity: () => on.continuity, restartGuard: () => on.restartGuard },
    allowed: (id: string) => !off.has(id),
    log: () => {},
  } as unknown as Kernel;
  const dir = path.join(os.homedir(), "monitor");
  const remoteDeps = { rows: () => [], dirs: { monitorDir: dir, healthDir: path.join(dir, "health") }, autoResume: { row: () => null } } as unknown as RemoteFeatureDeps;
  const features = {
    remote: remoteFeature(kernel, remoteDeps),
    continuity: continuityFeature(kernel, { probes, machineIdleMs: idleMs, gate, othersBusy: () => false }),
    wake: wakeFeature(kernel, { probes, gate, titleOf: () => undefined, yieldTo: () => false }),
    restartGuard: restartGuardFeature(kernel, { idleMs }),
  };
  const enabled = () => Object.fromEntries(Object.entries(features).map(([key, f]) => [key, f.enabled()]));
  return { on, off, features, enabled };
}

describe("feature modules", () => {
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
    for (const id of ["wake", "continuity", "restartGuard"]) off.add(id);
    expect(enabled()).toEqual({ remote: false, continuity: false, wake: false, restartGuard: false });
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

  it("report a failed start as their own error and leave the others running", () => {
    const broken = (what: string) => ({ get [what](): never { throw new Error(`no ${what}`); } });
    const failing = { ...build({ ctx: broken("subscriptions") }).features, continuity: build({ host: broken("storage") }).features.continuity };
    for (const key of Object.keys(failing) as Array<keyof typeof failing>) {
      const stages = stageGuard(() => {}, () => 1000);
      const registry = new FeatureRegistry<{ shared: [] }>(stages);
      const feature: SwitchableFeature<{ shared: [] }> = failing[key];
      const calls: string[] = [];
      const handle = registry.register(feature);
      registry.register({ name: "sessions", refresh: () => void calls.push("sessions") });
      handle.start();
      registry.refresh({ shared: [] });
      expect(calls).toEqual(["sessions"]);
      const statuses = featureStatuses(Object.fromEntries(Object.keys(failing).map((k) => [k, true])), stages.lastFailures(), 100_000);
      expect(Object.entries(statuses).filter(([, status]) => status === "error").map(([name]) => name)).toEqual([key]);
    }
  });
});
