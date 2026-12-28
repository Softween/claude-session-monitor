/** The two webview views. VS Code asks for each once, so the loader keeps the open ones and has the build that runs draw them. */
import type * as vscode from "vscode";
import type { ViewId } from "./loadRuntime";
import type { RuntimeScope } from "./runtimeScope";

type Shown = Parameters<vscode.WebviewViewProvider["resolveWebviewView"]>;

export class ViewHost {
  private readonly shown = new Map<ViewId, Shown>();
  private readonly drawnBy = new Map<ViewId, { provider: vscode.WebviewViewProvider; scope: RuntimeScope }>();

  /** What VS Code gets for `id`. */
  provider(id: ViewId): vscode.WebviewViewProvider {
    return {
      resolveWebviewView: (...shown) => {
        this.shown.set(id, shown);
        shown[0].onDidDispose(() => {
          if (this.shown.get(id) === shown) this.shown.delete(id);
        });
        return this.draw(id);
      },
    };
  }

  drawWith(id: ViewId, provider: vscode.WebviewViewProvider, scope: RuntimeScope): void {
    this.drawnBy.set(id, { provider, scope });
  }

  /** The views that are open already get their page from the build that has just started. */
  redraw(): void {
    for (const id of this.shown.keys()) void this.draw(id);
  }

  private draw(id: ViewId): Thenable<void> | void {
    const shown = this.shown.get(id);
    const by = this.drawnBy.get(id);
    if (shown && by) return by.provider.resolveWebviewView(by.scope.view(shown[0]), shown[1], shown[2]);
  }
}
