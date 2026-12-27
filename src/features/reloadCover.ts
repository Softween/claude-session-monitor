/**
 * reloadCover.ts - a text tab in front of the Claude Code tabs while the window
 * reloads (dailyReload.ts), so that the process that draws them ends.
 *
 * Right after a reload VS Code shows each editor group's front tab again. A
 * Claude Code tab there can load into the old process, which then lives on with
 * what its former pages held. Measured with ten 60 MB pages, VS Code 1.151.1,
 * 2026-12-27: after 2 of 3 plain reloads the process was still there a minute
 * later with all of it (653 MB, 642 MB after); with a text tab in front it was
 * gone within 11 s in 3 of 3, and a page shown then took 89 MB.
 *
 * The tab shows a file in the extension's storage: it is still there after the
 * reload, says what happens, and closes without a question. The new extension
 * host closes it after COVER_MS; the tab behind it is in front again then.
 */
import * as vscode from "vscode";
import { isClaudePanelTab } from "../kernel/editorTabs";

export const COVER_MS = 30_000; // the process was gone 11 s after the reload
const COVER_FILE = "claude-tabs-return-shortly.txt";
const TEXTS = {
  en: "This window was reloaded to free the memory of its Claude Code tabs.\nThey come back in about half a minute; this tab closes by itself.\n",
  tr: "Bu pencere, Claude sekmelerinin belleğini boşaltmak için yenilendi.\nSekmeler yarım dakika içinde geri gelir, bu sekme kendiliğinden kapanır.\n",
} as const;

const isCoverFile = (uri: vscode.Uri): boolean => uri.path.endsWith(`/${COVER_FILE}`);
const isCover = (tab: vscode.Tab): boolean => tab.input instanceof vscode.TabInputText && isCoverFile(tab.input.uri);
/** The user wrote into it, meant for a prompt perhaps: it is theirs then, saved or not. */
const writtenInto = (): boolean => vscode.workspace.textDocuments.some((d) => isCoverFile(d.uri) && !Object.values<string>(TEXTS).includes(d.getText()));

/** Why this window goes without the text tab: VS Code would close one of the user's tabs for it, or show another one after it. */
function obstacle(): string | undefined {
  const editor = vscode.workspace.getConfiguration("workbench.editor");
  if (editor.get("limit.enabled") === true) return "workbench.editor.limit.enabled is on";
  if (editor.get("focusRecentEditorAfterClose") === false) return "workbench.editor.focusRecentEditorAfterClose is off";
  return writtenInto() ? "the last one has text of the user in it" : undefined;
}

/** Puts the text in front of every editor group that shows a Claude Code tab; throws when a group stays without it. */
export async function coverClaudeTabs(ctx: Pick<vscode.ExtensionContext, "globalStorageUri">, turkish: boolean): Promise<void> {
  const groups = vscode.window.tabGroups.all.filter((g) => g.activeTab && isClaudePanelTab(g.activeTab));
  if (!groups.length) return;
  const why = obstacle();
  if (why) throw new Error(why);
  const file = vscode.Uri.joinPath(ctx.globalStorageUri, COVER_FILE);
  await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(TEXTS[turkish ? "tr" : "en"]));
  const doc = await vscode.workspace.openTextDocument(file);
  let failed: unknown;
  for (const { viewColumn } of groups) {
    await vscode.window.showTextDocument(doc, { viewColumn, preview: false, preserveFocus: true }).then(undefined, (e: unknown) => (failed = e));
  }
  if (failed) throw failed;
}

/** Closes the text tabs, unless the user wrote into them. */
export async function uncover(log: (msg: string) => void): Promise<void> {
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isCover));
  if (!tabs.length) return;
  if (writtenInto()) return log("daily reload: the text tab stays open, the user wrote into it");
  const closed = await Promise.resolve(vscode.window.tabGroups.close(tabs, true)).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
  log(closed === true ? "daily reload: text tab closed, the Claude Code tabs are back in front" : `daily reload: the text tab could not be closed: ${closed || "refused"}`);
}

/** uncover after COVER_MS: in the reloaded window, or in this one when the reload did not happen. */
export function uncoverLater(ctx: Pick<vscode.ExtensionContext, "subscriptions">, log: (msg: string) => void): void {
  const timer = setTimeout(() => void uncover(log), COVER_MS);
  ctx.subscriptions.push({ dispose: () => clearTimeout(timer) });
}
