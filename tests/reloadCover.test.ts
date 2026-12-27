import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ groups: [] as any[], written: [] as [string, string][], closeFails: false }));

vi.mock("vscode", () => {
  class TabInputText { constructor(readonly uri: { path: string }) {} }
  class TabInputWebview { constructor(readonly viewType: string) {} }
  const drop = (tab: any): void => {
    for (const g of env.groups) if (g.tabs.includes(tab)) (g.tabs = g.tabs.filter((t: any) => t !== tab)), (g.activeTab = g.tabs[0]);
  };
  return {
    TabInputText,
    TabInputWebview,
    Uri: { joinPath: (base: { path: string }, name: string) => ({ path: `${base.path}/${name}` }) },
    workspace: {
      fs: { writeFile: async (uri: { path: string }, data: Uint8Array) => void env.written.push([uri.path, new TextDecoder().decode(data)]) },
      openTextDocument: async (uri: { path: string }) => ({ uri }),
    },
    window: {
      tabGroups: {
        get all() { return env.groups; },
        close: async (tabs: any[]) => {
          if (env.closeFails) throw new Error("no");
          tabs.forEach(drop);
          return true;
        },
      },
      showTextDocument: async (doc: { uri: { path: string } }, opt: { viewColumn: number; preview: boolean; preserveFocus: boolean }) => {
        expect(opt).toMatchObject({ preview: false, preserveFocus: true }); // a preview tab would replace the user's own
        const g = env.groups.find((x) => x.viewColumn === opt.viewColumn);
        g.tabs.push((g.activeTab = { label: "cover", input: new TabInputText(doc.uri) }));
      },
    },
  };
});

import * as vscode from "vscode";
import { COVER_MS, coverClaudeTabs, uncoverLater } from "../src/features/reloadCover";

const claude = (label: string): any => ({ label, input: new (vscode.TabInputWebview as any)("mainThreadWebview-claudeVSCodePanel") });
const file = (path: string): any => ({ label: path, input: new (vscode.TabInputText as any)({ path }) });
const group = (viewColumn: number, ...tabs: any[]): any => ({ viewColumn, tabs, activeTab: tabs[0] });
const ctx = (): any => ({ globalStorageUri: { path: "/storage" }, subscriptions: [] });
const front = (): string[] => env.groups.map((g) => g.activeTab?.label);

describe("reload cover", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    env.groups = [];
    env.written = [];
    env.closeFails = false;
  });
  afterEach(() => vi.useRealTimers());

  it("puts the text in front of every group that shows a Claude Code tab, and of no other", async () => {
    env.groups = [group(1, claude("a"), claude("b")), group(2, file("/x.ts"), claude("c")), group(3, claude("d"))];
    await coverClaudeTabs(ctx(), false);
    expect(front()).toEqual(["cover", "/x.ts", "cover"]);
    expect(env.written).toHaveLength(1);
    expect(env.written[0][0]).toMatch(/^\/storage\/.+\.txt$/);
  });

  it("does nothing without a Claude Code tab in front", async () => {
    env.groups = [group(1, file("/x.ts"), claude("c")), group(2)];
    await coverClaudeTabs(ctx(), false);
    expect(front()).toEqual(["/x.ts", undefined]);
    expect(env.written).toEqual([]);
  });

  it("speaks Turkish when asked", async () => {
    env.groups = [group(1, claude("a"))];
    await coverClaudeTabs(ctx(), true);
    expect(env.written[0][1]).toContain("sekme");
  });

  it("the new window closes it after COVER_MS, so the tab behind it is in front again, and leaves other files alone", async () => {
    env.groups = [group(1, claude("a"), file("/x.ts"))];
    await coverClaudeTabs(ctx(), false);
    const logs: string[] = [];
    uncoverLater(ctx(), (m) => logs.push(m));
    await vi.advanceTimersByTimeAsync(COVER_MS - 1);
    expect(front()).toEqual(["cover"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(front()).toEqual(["a"]);
    expect(env.groups[0].tabs.map((t: any) => t.label)).toEqual(["a", "/x.ts"]);
    expect(logs).toEqual(["daily reload: text tab closed, the Claude Code tabs are back in front"]);
  });

  it("a window without one logs nothing, and closing the window stops the timer", async () => {
    env.groups = [group(1, claude("a"))];
    const logs: string[] = [];
    uncoverLater(ctx(), (m) => logs.push(m));
    await vi.advanceTimersByTimeAsync(COVER_MS);
    const c = ctx();
    uncoverLater(c, (m) => logs.push(m));
    await coverClaudeTabs(ctx(), false);
    c.subscriptions.forEach((d: any) => d.dispose());
    await vi.advanceTimersByTimeAsync(COVER_MS);
    expect(logs).toEqual([]);
    expect(front()).toEqual(["cover"]);
  });

  it("a tab that cannot be closed is only logged", async () => {
    env.groups = [group(1, claude("a"))];
    await coverClaudeTabs(ctx(), false);
    env.closeFails = true;
    const logs: string[] = [];
    uncoverLater(ctx(), (m) => logs.push(m));
    await vi.advanceTimersByTimeAsync(COVER_MS);
    expect(logs).toEqual(["daily reload: the text tab could not be closed: no"]);
  });
});
