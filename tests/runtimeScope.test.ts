import { describe, expect, it, vi } from "vitest";
import { RuntimeScope } from "../src/runtimeScope";

/** Like VS Code's: frozen namespaces, and a secret store that only works as itself. */
class Secrets {
  #token = "t";
  listeners = 0;
  get = (): string => this.#token;
  read(): string {
    return this.#token;
  }
  onDidChange(): { dispose(): void } {
    this.listeners++;
    return { dispose: () => void this.listeners-- };
  }
}

function host() {
  const open = new Set<string>();
  const made = (name: string) => {
    if (open.has(name)) throw new Error(`${name} already exists`);
    open.add(name);
    return { dispose: () => void open.delete(name) };
  };
  const api = Object.freeze({
    version: "1.150.0",
    ThemeColor: class {},
    commands: Object.freeze({ registerCommand: (id: string) => made(id), executeCommand: (id: string) => `ran ${id}` }),
    window: Object.freeze({
      createStatusBarItem: () => made("status bar"),
      createTerminal: () => made("terminal"),
      onDidChangeWindowState: () => made("window state"),
      tabGroups: Object.freeze({ all: [], onDidChangeTabs: () => made("tabs") }),
    }),
    workspace: Object.freeze({ isTrusted: true }),
  });
  const secrets = new Secrets();
  const ctx = Object.freeze({ subscriptions: [], secrets, extension: { id: "x", packageJSON: { version: "1.0.0", name: "x" } }, asAbsolutePath: (p: string) => `/ext/${p}` });
  const scope = new RuntimeScope(api as any, ctx as any, "2.0.0+ab");
  return { open, api, secrets, ctx, scope };
}

describe("RuntimeScope", () => {
  it("a picker or a modal holds the build, and an answer that comes after the end reaches nobody", async () => {
    const answers: Array<(picked: string) => void> = [];
    const ask = () => new Promise<string>((over) => answers.push(over));
    const window = Object.freeze({ tabGroups: Object.freeze({}), showQuickPick: ask, showWarningMessage: ask });
    const scope = new RuntimeScope({ window } as any, { subscriptions: [] } as any, "2.0.0");
    const { showQuickPick, showWarningMessage } = scope.api.window;
    for (const inFront of [() => showQuickPick(["opus"]), () => showWarningMessage("Switch?", { modal: true }, "opus")]) {
      const asked = inFront();
      expect(scope.asking()).toBe(true);
      answers.pop()!("opus");
      expect(await asked).toBe("opus");
      expect(scope.asking()).toBe(false);
    }
    const reached = vi.fn();
    void showWarningMessage("Pin its key?", "Review…").then(reached);
    expect(scope.asking()).toBe(false);
    scope.end();
    answers.pop()!("Review…");
    await new Promise((over) => setImmediate(over));
    expect(reached).not.toHaveBeenCalled();
  });

  it("takes back everything the runtime registered, kept or not, but no terminal", () => {
    const { open, secrets, ctx, scope } = host();
    scope.ctx.subscriptions.push(scope.api.commands.registerCommand("a", () => {}));
    scope.api.commands.registerCommand("b", () => {}); // never handed to ctx.subscriptions
    scope.api.window.createStatusBarItem();
    scope.api.window.createTerminal();
    scope.api.window.onDidChangeWindowState(() => {});
    scope.api.window.tabGroups.onDidChangeTabs(() => {});
    scope.ctx.secrets.onDidChange(() => {});
    expect([...open].sort()).toEqual(["a", "b", "status bar", "tabs", "terminal", "window state"]);
    expect(secrets.listeners).toBe(1);
    scope.end();
    expect([...open]).toEqual(["terminal"]);
    expect(secrets.listeners).toBe(0);
    expect(ctx.subscriptions).toEqual([]); // the loader's own list is not the runtime's
  });

  it("passes everything else on to VS Code's own objects", () => {
    const { api, scope } = host();
    expect(scope.api.version).toBe("1.150.0");
    expect(scope.api.ThemeColor).toBe(api.ThemeColor);
    expect(scope.api.workspace.isTrusted).toBe(true);
    expect(scope.api.commands.executeCommand("x")).toBe("ran x");
    expect((scope.ctx.secrets as any).read()).toBe("t");
    expect(scope.ctx.asAbsolutePath("a")).toBe("/ext/a");
    expect(scope.ctx.extension.id).toBe("x");
    expect(scope.ctx.extension.packageJSON).toEqual({ version: "2.0.0+ab", name: "x" }); // the build's version, not the installed one
  });

  it("ends what a step that was still under way registers after the end", () => {
    const { open, scope } = host();
    scope.end();
    scope.api.commands.registerCommand("late", () => {});
    expect([...open]).toEqual([]);
  });

  it("disposes the rest when one part throws, and says so", () => {
    const { open, scope } = host();
    scope.ctx.subscriptions.push({ dispose: () => { throw new Error("stuck"); } }, scope.api.commands.registerCommand("a", () => {}));
    expect(() => scope.end()).toThrow("1 part(s) of the runtime did not close: Error: stuck");
    expect([...open]).toEqual([]);
    expect(() => scope.end()).not.toThrow(); // once
  });

  it("a view takes nothing from a runtime that ended, and sends it nothing", async () => {
    const { scope } = host();
    let listener: ((m: unknown) => void) | undefined;
    const shown: any = {
      visible: true,
      badge: undefined,
      webview: {
        html: "",
        postMessage: vi.fn(async () => true),
        onDidReceiveMessage: (l: (m: unknown) => void) => ((listener = l), { dispose: () => void (listener = undefined) }),
      },
    };
    const view = scope.view(shown);
    view.webview.html = "<p>";
    view.badge = { value: 1, tooltip: "" };
    view.webview.onDidReceiveMessage(() => {});
    expect(shown.webview.html).toBe("<p>");
    expect(shown.badge).toEqual({ value: 1, tooltip: "" });
    expect(await view.webview.postMessage("a")).toBe(true);
    expect(listener).toBeDefined();
    scope.end();
    expect(listener).toBeUndefined();
    view.webview.html = "late";
    view.badge = undefined;
    expect(await view.webview.postMessage("b")).toBe(false);
    expect(shown.webview.html).toBe("<p>");
    expect(shown.badge).toEqual({ value: 1, tooltip: "" });
    expect(shown.webview.postMessage).toHaveBeenCalledTimes(1);
  });
});
