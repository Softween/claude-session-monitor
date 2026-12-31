import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ groups: [] as any[], tabs: [] as ((e: any) => void)[], groupsOf: [] as ((e: any) => void)[] }));

vi.mock("vscode", () => {
  const on = (list: ((e: any) => void)[]) => (f: (e: any) => void) => (list.push(f), { dispose: () => void list.splice(list.indexOf(f), 1) });
  return {
    TabInputWebview: class { constructor(readonly viewType: string) {} },
    window: { tabGroups: { get all() { return env.groups; }, onDidChangeTabs: on(env.tabs), onDidChangeTabGroups: on(env.groupsOf) } },
  };
});

import * as vscode from "vscode";
import { loadedClaudeTabs } from "../src/kernel/editorTabs";

const tab = (label: string, isActive = false, viewType = "mainThreadWebview-claudeVSCodePanel"): any => ({ label, isActive, input: new (vscode.TabInputWebview as any)(viewType) });
const changed = (...closed: any[]): void => env.tabs.forEach((f) => f({ opened: [], closed, changed: [] }));
const rebuilt = (): void => env.groupsOf.forEach((f) => f({ opened: [], closed: [], changed: [] }));
const show = (t: any): void => {
  for (const x of env.groups[0].tabs) x.isActive = x === t;
  changed();
};

describe("loadedClaudeTabs", () => {
  beforeEach(() => {
    env.groups = [];
    env.tabs.length = env.groupsOf.length = 0;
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
    changed(b);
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
    rebuilt();
    expect(loaded()).toBe(2);
  });

  it("new tabs share the title Claude Code: a closed or replaced one stands for no other", () => {
    const tabs = [tab("Claude Code", true), tab("Claude Code"), tab("Claude Code")];
    env.groups = [{ tabs }];
    const loaded = loadedClaudeTabs([]);
    env.groups = [{ tabs: [tab("Claude Code"), tab("Claude Code"), tab("Claude Code", true)] }];
    rebuilt();
    expect(loaded()).toBe(2); // the one shown before and the one in front: which of them it was cannot be told
    const [x, y, z] = env.groups[0].tabs;
    env.groups = [{ tabs: [y, z] }];
    changed(x);
    expect(loaded()).toBe(1);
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

  it("keeps the count when the next build takes over in the same window", () => {
    const [a, b, c] = [tab("a", true), tab("b"), tab("c")];
    env.groups = [{ tabs: [a, b, c] }];
    const [kept, subs]: [any, any[]] = [{}, []];
    loadedClaudeTabs(subs, kept);
    show(b);
    subs.forEach((s) => s.dispose());
    const loaded = loadedClaudeTabs([], kept);
    expect(loaded()).toBe(2);
    show(c);
    expect(loaded()).toBe(3);
  });

  it("stops listening with the extension", () => {
    const subs: any[] = [];
    loadedClaudeTabs(subs);
    subs.forEach((s) => s.dispose());
    expect([...env.tabs, ...env.groupsOf]).toEqual([]);
  });
});
