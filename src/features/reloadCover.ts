/**
 * reloadCover.ts - a text tab in front of the Claude Code tabs while the window
 * reloads (dailyReload.ts), so that the process that draws them ends.
 *
 * Right after a reload VS Code shows each editor group's front tab again. A
 * Claude Code tab there loads into the old process, which then lives on with
 * what its former pages held. Measured with ten 60 MB pages, VS Code 1.151.1,
 * 2026-12-27: 653 MB before a reload and 642 MB a minute after it; with a text
 * tab in front the process was gone after 11 s, and a page shown then took 89 MB.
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

const isCover = (tab: vscode.Tab): boolean => tab.input instanceof vscode.TabInputText && tab.input.uri.path.endsWith(`/${COVER_FILE}`);

/** Puts the text in front of every editor group that shows a Claude Code tab. */
export async function coverClaudeTabs(ctx: Pick<vscode.ExtensionContext, "globalStorageUri">, turkish: boolean): Promise<void> {
  const groups = vscode.window.tabGroups.all.filter((g) => g.activeTab && isClaudePanelTab(g.activeTab));
  if (!groups.length) return;
  const file = vscode.Uri.joinPath(ctx.globalStorageUri, COVER_FILE);
  await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(TEXTS[turkish ? "tr" : "en"]));
  const doc = await vscode.workspace.openTextDocument(file);
  for (const { viewColumn } of groups) await vscode.window.showTextDocument(doc, { viewColumn, preview: false, preserveFocus: true });
}

/** Closes the text tabs after COVER_MS: in the reloaded window, or in this one when the reload did not happen. */
export function uncoverLater(ctx: Pick<vscode.ExtensionContext, "subscriptions">, log: (msg: string) => void): void {
  const timer = setTimeout(() => {
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isCover));
    if (!tabs.length) return;
    void Promise.resolve(vscode.window.tabGroups.close(tabs, true)).then(
      () => log("daily reload: text tab closed, the Claude Code tabs are back in front"),
      (e: unknown) => log(`daily reload: the text tab could not be closed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }, COVER_MS);
  ctx.subscriptions.push({ dispose: () => clearTimeout(timer) });
}
