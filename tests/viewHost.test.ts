import { describe, expect, it, vi } from "vitest";
import { ViewHost } from "../src/viewHost";

describe("ViewHost", () => {
  it("has the build that runs draw a view that is open, until it is closed", () => {
    const host = new ViewHost();
    const id = "claudeSessionMonitor.view";
    const scope = (name: string): any => ({ view: (shown: any) => ({ shown, name }) });
    const first = { resolveWebviewView: vi.fn() };
    const second = { resolveWebviewView: vi.fn() };
    let closed = (): void => {};
    const shown: any = { onDidDispose: (l: () => void) => void (closed = l) };
    host.drawWith(id, first, scope("one"));
    host.redraw(); // nothing is open yet
    expect(first.resolveWebviewView).not.toHaveBeenCalled();
    void host.provider(id).resolveWebviewView(shown, "context" as any, "token" as any);
    expect(first.resolveWebviewView).toHaveBeenCalledWith({ shown, name: "one" }, "context", "token");

    host.drawWith(id, second, scope("two"));
    expect(second.resolveWebviewView).not.toHaveBeenCalled(); // only once that build has started
    host.redraw();
    expect(second.resolveWebviewView).toHaveBeenCalledWith({ shown, name: "two" }, "context", "token");
    closed();
    host.redraw();
    expect(first.resolveWebviewView).toHaveBeenCalledTimes(1);
    expect(second.resolveWebviewView).toHaveBeenCalledTimes(1);
  });
});
