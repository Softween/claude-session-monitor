import { describe, expect, it, vi } from "vitest";

const rec = vi.hoisted(() => ({ values: { enableCodex: true } as Record<string, unknown>, reads: 0, listeners: [] as Array<() => void> }));
vi.mock("vscode", () => ({
  ExtensionMode: { Development: 2 },
  workspace: {
    // As in VS Code: what it returns keeps the values of the moment it was asked for.
    getConfiguration: () => {
      rec.reads++;
      const values = { ...rec.values };
      return { get: (key: string, fallback: unknown) => values[key] ?? fallback };
    },
    onDidChangeConfiguration: (listener: () => void) => (rec.listeners.push(listener), { dispose() {} }),
  },
}));

import { hostGateway } from "../src/kernel/host";
import { settings } from "../src/kernel/settings";

describe("the settings of a window", () => {
  it("are read once however often a refresh asks, and anew after a change", () => {
    const ctx = { subscriptions: [], extensionMode: 1 } as any;
    const config = settings({ ...hostGateway(ctx, {} as any), trusted: () => true });
    for (let i = 0; i < 50; i++) expect(config.enabledProviders()).toEqual(["claude", "codex"]);
    expect(rec.reads).toBe(1);
    rec.values = { enableCodex: false };
    for (const listener of rec.listeners) listener();
    expect(config.enabledProviders()).toEqual(["claude"]);
    expect(rec.reads).toBe(2);
    expect(ctx.subscriptions).toHaveLength(1);
  });
});
