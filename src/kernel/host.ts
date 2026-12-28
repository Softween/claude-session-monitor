/** The VS Code side of one activation. Workspace folders and configuration can change while the window stays open. */
import * as vscode from "vscode";
import { storageDir, windowKey } from "../continuity";
import type { Loader } from "../loadRuntime";

export function hostGateway(ctx: vscode.ExtensionContext, loader: Loader) {
  const storage = storageDir(ctx.storageUri?.fsPath);
  let section: vscode.WorkspaceConfiguration | undefined; // kept until a setting changes: a refresh asks for it about a hundred times
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration(() => void (section = undefined))); // before every other listener, so they read the new values
  return {
    storage,
    win: windowKey(storage, process.pid),
    version: (ctx.extension?.packageJSON as { version?: string } | undefined)?.version ?? "0.0.0",
    development: ctx.extensionMode === vscode.ExtensionMode.Development,
    notify: (text: string) => void vscode.window.showInformationMessage(text),
    workspaceCwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    trusted: () => vscode.workspace.isTrusted,
    configuration: () => (section ??= vscode.workspace.getConfiguration("claudeSessionMonitor")),
    extensionInfo: (id: string) => {
      const ext = vscode.extensions.getExtension(id);
      return ext ? { version: String((ext.packageJSON as { version?: unknown } | undefined)?.version ?? ""), active: ext.isActive } : undefined;
    },
    commands: () => vscode.commands.getCommands(true),
    tabViews: () =>
      vscode.window.tabGroups.all.flatMap((g) =>
        g.tabs.flatMap((t) => {
          const viewType = (t.input as { viewType?: unknown } | undefined)?.viewType;
          return typeof viewType === "string" ? [{ label: t.label, viewType }] : [];
        }),
      ),
    registerView: loader.registerView,
    restartGuard: loader.restartGuard,
  };
}
