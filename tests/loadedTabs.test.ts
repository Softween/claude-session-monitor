import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ groups: [] as any[], listeners: [] as (() => void)[] }));

vi.mock("vscode", () => {
  const on = (f: () => void) => (env.listeners.push(f), { dispose: () => void env.listeners.splice(env.listeners.indexOf(f), 1) });
  return {
    TabInputWebview: class { constructor(readonly viewType: string) {} },
    window: { tabGroups: { get all() { return env.groups; }, onDidChangeTabs: on, onDidChangeTabGroups: on } },
  };
});

import * as vscode from "vscode";
import { loadedClaudeTabs } from "../src/kernel/editorTabs";

const tab = (label: string, isActive = false, viewType = "mainThreadWebview-claudeVSCodePanel"): any => ({ label, isActive, input: new (vscode.TabInputWebview as any)(viewType) });
const changed = (): void => env.listeners.forEach((f) => f());
const show = (t: any): void => {
  for (const x of env.groups[0].tabs) x.isActive = x === t;
  changed();
};

describe("loadedClaudeTabs", () => {
  beforeEach(() => {
    env.groups = [];
    env.listeners = [];
  });

  it("after a reload only the tab in front is loaded; each tab shown since counts until it closes", () => {
    const [a, b, c] = [tab("a", true), tab("b"), tab("c")];
    env.groups = [{ tabs: [a, b, c] }];
    const loaded = loadedClaudeTabs([]);
    expect(loaded()).toBe(1);
    show(b);
    show(a);
    expect(loaded()).toBe(2);
    env.groups[0].tabs = [a, c];
    changed();
    expect(loaded()).toBe(1);
  });

  it("other webviews do not count", () => {
    env.groups = [{ tabs: [tab("preview", true, "markdown.preview")] }];
    expect(loadedClaudeTabs([])()).toBe(0);
  });

  it("keeps the count when VS Code replaces the tab objects, as it does when a group is added or moved", () => {
    env.groups = [{ tabs: [tab("a", true), tab("b"), tab("c")] }];
    const loaded = loadedClaudeTabs([]);
    show(env.groups[0].tabs[1]);
    env.groups = [{ tabs: [tab("a"), tab("c")] }, { tabs: [tab("b", true)] }];
    changed();
    expect(loaded()).toBe(2);
  });

  it("follows a tab whose title changes", () => {
    const [a, b] = [tab("a", true), tab("b")];
    env.groups = [{ tabs: [a, b] }];
    const loaded = loadedClaudeTabs([]);
    show(b);
    a.label = "a, renamed";
    changed();
    expect(loaded()).toBe(2);
  });

  it("stops listening with the extension", () => {
    const subs: any[] = [];
    loadedClaudeTabs(subs);
    subs.forEach((s) => s.dispose());
    expect(env.listeners).toEqual([]);
  });
});
