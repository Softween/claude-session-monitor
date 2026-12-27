/** The one place that registers commands: extension.ts hands it each module's table, a feature its own table when it starts. */
import * as vscode from "vscode";

/** What each command runs, by its id; VS Code passes on whatever the caller gave it. */
export type Commands = Readonly<Record<string, (...args: any[]) => unknown>>;

export function commandRouter(ctx: vscode.ExtensionContext): (commands: Commands) => void {
  return (commands) => {
    for (const [id, run] of Object.entries(commands)) ctx.subscriptions.push(vscode.commands.registerCommand(id, run));
  };
}
