import { afterEach, describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({
  codex: [] as Array<{ home?: string; disposed: boolean; answer(snapshot: unknown): void; fail(error: Error): void }>, // the app-server clients, oldest first
}));

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-data-features-test-home" };
});
vi.mock("vscode", () => ({}));
vi.mock("../src/providers/codex", async (orig) => ({
  ...(await orig<typeof import("../src/providers/codex")>()),
  CodexAppServerClient: class {
    disposed = false;
    answer!: (snapshot: unknown) => void;
    fail!: (error: Error) => void;
    constructor(_executable: string, _timeoutMs?: number, readonly home?: string) {
      rec.codex.push(this);
    }
    refresh = () => new Promise((resolve, reject) => ([this.answer, this.fail] = [resolve, reject]));
    refreshUsage = async () => ({ usage: null, health: { provider: "codex", state: "ready" } });
    dispose() {
      this.disposed = true;
    }
  },
}));

import { codexFeature } from "../src/features/codex";
import { FEATURES, featureStatuses } from "../src/health";
import { FeatureRegistry, type Kernel, type SwitchableFeature } from "../src/kernel/features";
import { stageGuard } from "../src/safeStage";

/** The features by their health file key, over one kernel whose switches and settings a test sets. */
function build() {
  const on = { claude: true, codex: true };
  const settings = new Map<string, unknown>();
  const asked: string[] = []; // what the features asked extension.ts to do
  const kernel = {
    ctx: { subscriptions: [] },
    host: { workspaceCwd: () => "/w", configuration: () => ({ get: (key: string, fallback: unknown) => (settings.has(key) ? settings.get(key) : fallback) }) },
    config: { claudeEnabled: () => on.claude, codexEnabled: () => on.codex, codexExtraHomes: () => settings.get("codexExtraHomes") },
    allowed: () => true,
    log: () => {},
  } as unknown as Kernel;
  const features = {
    codex: codexFeature(kernel, { workspaceOnly: () => false, changed: () => void asked.push("codex changed") }),
  };
  return { on, settings, asked, features };
}

/** Refreshes one feature as extension.ts does and returns its status in the health file. */
async function statusAfterRefresh<Input>(key: string, feature: SwitchableFeature<Input>, input: Input, during: () => void = () => {}): Promise<string> {
  const stages = stageGuard(() => {}, () => 1000);
  const registry = new FeatureRegistry<Input>(stages);
  registry.register(feature);
  registry.refresh(input);
  during();
  await new Promise((resolve) => setImmediate(resolve));
  return featureStatuses({ [key]: feature.enabled() }, stages.lastFailures(), 1000)[key];
}

afterEach(() => {
  vi.restoreAllMocks();
  rec.codex.length = 0;
});

it("the features carry the stage names the health file looks for", () => {
  for (const [key, feature] of Object.entries(build().features)) expect(FEATURES[key].stages).toEqual([feature.name]);
});

describe("codex", () => {
  const thread = { key: "codex:t1", provider: "codex", sessionId: "t1", title: "a thread" };
  const ready = (sessions: unknown[] = []) => ({ sessions, usage: null, health: { provider: "codex", state: "ready" } });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("hands out the last poll and asks for a redraw only when it brought other data", async () => {
    const { features: { codex }, asked } = build();
    expect(codex.snapshot().health.state).toBe("loading");
    for (const [snapshot, redraws] of [[ready([thread]), 1], [ready([thread]), 1], [ready(), 2]] as const) {
      const poll = codex.poll(true);
      rec.codex[0].answer(snapshot);
      await poll;
      expect(codex.snapshot()).toBe(snapshot);
      expect(asked).toHaveLength(redraws);
    }
    expect(rec.codex).toHaveLength(1);
  });

  it("follows its switch: off, a refresh starts nothing and a poll drops the connection", async () => {
    const { features: { codex }, on } = build();
    on.codex = false;
    expect(codex.enabled()).toBe(false);
    await codex.refresh?.({ now: 0 });
    expect(rec.codex).toEqual([]);
    on.codex = true;
    void codex.refresh?.({ now: 0 });
    expect(rec.codex).toHaveLength(1);
    on.codex = false;
    await codex.poll(true);
    expect(rec.codex[0].disposed).toBe(true);
  });

  it("drops the answer of a connection its settings replaced; codexPollSeconds alone keeps the connection", async () => {
    const { features: { codex }, asked } = build();
    void codex.poll(true);
    codex.configChanged((setting) => setting === "claudeSessionMonitor.codexPollSeconds");
    expect(rec.codex.map((c) => c.disposed)).toEqual([false]);
    codex.configChanged((setting) => setting === "claudeSessionMonitor.codexExecutable");
    expect(rec.codex.map((c) => c.disposed)).toEqual([true]);
    rec.codex[0].answer(ready([thread]));
    await settled();
    expect(codex.snapshot()).toMatchObject({ sessions: [], health: { state: "loading" } });
    expect(asked).toEqual([]);
  });

  it("polls the extra logins next to the main one, and dispose ends every connection for good", async () => {
    const { features: { codex }, settings } = build();
    settings.set("codexExtraHomes", ["/homes/second", "relative/is/ignored"]);
    const poll = codex.poll(true);
    rec.codex[0].answer(ready());
    await poll;
    expect(rec.codex.map((c) => c.home)).toEqual([undefined, "/homes/second"]);
    expect(codex.accounts().extras).toMatchObject([{ home: "/homes/second", health: { state: "ready" } }]);
    void codex.dispose?.();
    await codex.poll(true);
    expect(rec.codex.map((c) => c.disposed)).toEqual([true, true]);
  });

  it("a poll that throws puts codex in error in the health file", async () => {
    expect(await statusAfterRefresh("codex", build().features.codex, { now: 0 }, () => rec.codex[0].fail(new Error("gone")))).toBe("error");
    expect(await statusAfterRefresh("codex", build().features.codex, { now: 0 }, () => rec.codex[1].answer(ready()))).toBe("ok");
  });
});
