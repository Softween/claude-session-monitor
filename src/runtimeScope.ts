/**
 * What one runtime gets as `vscode` and `ctx`: the loader's own, except that everything it registers is
 * remembered, so that end() takes all of it back, also from a build that failed halfway through its start.
 * The answer to a notification that stands longer than its build is dropped: nothing could stop what it starts.
 * Any other question holds the build (asking).
 * Terminals stay: they outlive the build that opened them. Timers and processes are the runtime's own to
 * end; the smoke test fails on a timer that is left.
 */
import type * as vscode from "vscode";

const REGISTERS = /^(?:on[A-Z]|register|create(?!Terminal$))/; // the calls of the API that return a Disposable
const ASKS = /^show(?:QuickPick|InputBox|\w+Message|\w+Dialog)$/;
const NAMESPACES = ["authentication", "commands", "comments", "debug", "env", "extensions", "languages", "notebooks", "scm", "tasks", "tests", "window", "workspace"] as const;

export class RuntimeScope {
  readonly api: typeof vscode;
  readonly ctx: vscode.ExtensionContext;
  private readonly registered: vscode.Disposable[] = [];
  private ended = false;
  private open = 0; // questions in front of the user

  /** `version`: the build's own, which ctx.extension then names instead of the installed extension's. */
  constructor(api: typeof vscode, ctx: vscode.ExtensionContext, version: string) {
    const parts = NAMESPACES.filter((name) => name in api).map((name) => {
      const own = name === "window" ? { tabGroups: this.over(api.window.tabGroups) } : {};
      return [name, { enumerable: true, value: this.over(api[name], own) }] as const;
    });
    this.api = Object.create(api, Object.fromEntries(parts)) as typeof vscode;
    const extension = ctx.extension && this.over(ctx.extension, { packageJSON: { ...ctx.extension.packageJSON, version } });
    this.ctx = this.over(ctx, { subscriptions: [], secrets: ctx.secrets && this.over(ctx.secrets), extension });
  }

  /** A picker, an input or a modal waits for the user. */
  asking(): boolean {
    return this.open > 0;
  }

  /** The view as this runtime sees it. After end() it takes and sends nothing: another build draws the page then. */
  view(shown: vscode.WebviewView): vscode.WebviewView {
    const postMessage = (message: unknown): Thenable<boolean> => (this.ended ? Promise.resolve(false) : shown.webview.postMessage(message));
    return this.over(shown, { webview: this.over(shown.webview, { postMessage }) });
  }

  /** Disposes ctx.subscriptions in their order, as VS Code does, then what is not in there; throws at the end when one of them threw. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    const errors: unknown[] = [];
    for (const d of [...this.ctx.subscriptions, ...this.registered]) {
      try {
        d?.dispose();
      } catch (e) {
        errors.push(e);
      }
    }
    this.registered.length = 0;
    if (errors.length) throw new AggregateError(errors, `${errors.length} part(s) of the runtime did not close: ${errors.map(String).join("; ").slice(0, 500)}`);
  }

  /** `target` with `own` members in front. The proxy stands on an empty object: VS Code freezes some of its own, and a proxy may not answer differently for those. */
  private over<T extends object>(target: T, own: object = {}): T {
    return new Proxy({} as T, {
      get: (_, key) => {
        if (Object.hasOwn(own, key)) return Reflect.get(own, key);
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (typeof key !== "string") return value.bind(target);
        if (ASKS.test(key)) return (...args: unknown[]) => this.ask(value.apply(target, args), !key.endsWith("Message") || args.some((a) => !!(a as vscode.MessageOptions)?.modal));
        if (!REGISTERS.test(key)) return value.bind(target);
        return (...args: unknown[]) => this.remember(value.apply(target, args));
      },
      set: (_, key, value) => this.ended || Reflect.set(target, key, value),
      has: (_, key) => key in own || key in target,
    });
  }

  private async ask<T>(answer: Thenable<T>, inFront: boolean): Promise<T> {
    if (inFront) this.open++;
    try {
      const given = await answer;
      return this.ended ? await new Promise<never>(() => {}) : given; // no answer at all: "dismissed" would be taken for a choice
    } finally {
      if (inFront) this.open--;
    }
  }

  private remember<T>(made: T): T {
    const d = made as vscode.Disposable;
    if (typeof d?.dispose === "function") {
      if (this.ended) d.dispose(); // a step that was still under way when the runtime ended
      else this.registered.push(d);
    }
    return made;
  }
}
