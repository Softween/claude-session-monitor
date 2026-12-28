import * as fs from "fs";
import { describe, expect, it } from "vitest";
import { featureStatuses } from "../src/health";
import { FeatureRegistry } from "../src/kernel/features";
import { settings, type SettingsHost } from "../src/kernel/settings";
import { stageGuard } from "../src/safeStage";

describe("FeatureRegistry", () => {
  it("settled() waits for what the features have under way, also when it fails", async () => {
    const failed: string[] = [];
    const registry = new FeatureRegistry<void>({ safe: (_: string, fn: () => unknown) => fn(), fail: (stage: string) => void failed.push(stage) } as any);
    let over = (): void => {};
    registry.register({ name: "slow", refresh: () => new Promise<void>((resolve) => (over = resolve)) });
    registry.register({ name: "broken", refresh: () => Promise.reject(new Error("no")) });
    registry.register({ name: "quick", refresh: () => undefined });
    registry.refresh();
    let done = false;
    const settled = registry.settled().then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect([done, failed]).toEqual([false, ["broken"]]);
    over();
    await settled;
    await registry.settled(); // nothing is left
  });

  it("isolates each hook, keeps refresh order independent of start order and stops dispatch after disposal", () => {
    const lines: string[] = [];
    const stages = stageGuard((line) => lines.push(line), () => 1000);
    const registry = new FeatureRegistry<number>(stages);
    const calls: string[] = [];
    const channel = registry.register({
      name: "continuity",
      start() { calls.push("start"); },
      refresh(n) { calls.push(`continuity ${n}`); },
      dispose() { calls.push("dispose"); },
    });
    const wake = registry.register({
      name: "tab wake",
      start(reason) { throw new Error(reason); },
      refresh(n) {
        calls.push(`wake ${n}`);
        throw new Error("observe failed");
      },
      dispose() { throw new Error("dispose failed"); },
    });
    registry.register({ name: "sessions", refresh(n) { calls.push(`sessions ${n}`); } });

    wake.start();
    channel.start();
    registry.refresh(1);
    wake.start("configuration");
    registry.refresh(2);
    wake.dispose();
    wake.start("configuration");
    wake.dispose();
    channel.dispose();
    registry.refresh(3);
    expect(calls).toEqual(["start", "continuity 1", "wake 1", "sessions 1", "continuity 2", "wake 2", "sessions 2", "dispose", "sessions 3"]);
    expect(lines).toHaveLength(4);
    expect(stages.counts()).toEqual(new Map([
      ["tab wake start: Error: activation", 1],
      ["tab wake start: Error: configuration", 1],
      ["tab wake: Error: observe failed", 2],
      ["tab wake dispose: Error: dispose failed", 1],
    ]));
    expect(featureStatuses({ wake: true, continuity: true }, stages.lastFailures(), 100_000)).toMatchObject({ wake: "error", continuity: "ok" });
  });

  it("records rejections under the same stages without delaying the next feature", async () => {
    const stages = stageGuard(() => {}, () => 1000);
    const registry = new FeatureRegistry<void>(stages);
    const reject = async () => { throw new Error("failed"); };
    const broken = registry.register({ name: "remote bridge", start: reject, refresh: reject, dispose: reject });
    let refreshed = false;
    registry.register({ name: "limits", refresh() { refreshed = true; } });
    broken.start();
    registry.refresh();
    broken.dispose();
    expect(refreshed).toBe(true);
    await Promise.resolve();
    expect([...stages.lastFailures().keys()]).toEqual(["remote bridge start", "remote bridge", "remote bridge dispose"]);
  });
});

describe("module state", () => {
  it("lives in instances: the loader, the runtime, the kernel, the features and the remote snapshot keep none at module level", () => {
    const files = ["src/extension.ts", "src/loadRuntime.ts", "src/runtime.ts", "src/remote.ts", ...["src/kernel", "src/features"].flatMap((dir) => fs.readdirSync(dir).map((name) => `${dir}/${name}`))];
    const state = files.flatMap((file) =>
      fs.readFileSync(file, "utf8").split("\n").filter((line) => /^(export )?(let |var |const .* = new )/.test(line)).map((line) => `${file}: ${line}`),
    );
    expect(state).toEqual([]);
  });
});

describe("kernel settings", () => {
  function fixture() {
    const values = new Map<string, unknown>();
    const globals = new Map<string, unknown>();
    let trusted = false;
    const host: SettingsHost = {
      trusted: () => trusted,
      configuration: () => ({
        get: <T>(key: string, fallback: T) => values.has(key) ? values.get(key) as T : fallback,
        inspect: <T>(key: string) => ({ globalValue: globals.get(key) as T | undefined }),
      }),
    };
    return { values, globals, config: settings(host), trust: () => { trusted = true; } };
  }

  it("keeps the defaults and follows live changes, including the polling floor and plan label cleanup", () => {
    const { values, config } = fixture();
    expect(config.enabledProviders()).toEqual(["claude", "codex"]);
    expect(config.pollMs()).toBe(1500);
    expect(config.wake()).toBe(false);
    expect(config.tabAutomation()).toBe(true);
    values.set("enableClaude", false);
    values.set("pollIntervalMs", 100);
    values.set("wakeDeadTabs", true);
    values.set("tabAutomation", false);
    values.set("planLabels", { " CoDeX ": " Demo ", claude: " ", other: 7 });
    expect(config.enabledProviders()).toEqual(["codex"]);
    expect(config.pollMs()).toBe(500);
    expect(config.wake()).toBe(true);
    expect(config.tabAutomation()).toBe(false);
    expect(config.planLabels()).toEqual({ codex: "Demo" });
    expect(config.planLabelFor("Codex")).toBe("Demo");
  });

  it("reads extra Codex homes only from user settings in a trusted workspace", () => {
    const { values, globals, config, trust } = fixture();
    values.set("codexExtraHomes", ["/workspace"]);
    globals.set("codexExtraHomes", ["/example"]);
    expect(config.codexExtraHomes()).toBeUndefined();
    trust();
    expect(config.codexExtraHomes()).toEqual(["/example"]);
  });
});
