/** The status bar item: how many sessions work, wait or are done, and the active Claude login's usage. */
import * as vscode from "vscode";
import { activeName } from "../activeAccount";
import { countBuckets } from "../core";
import type { AccountState, OfficialUsage } from "../kernel/accountState";
import type { Kernel } from "../kernel/features";
import { countProviders } from "../providers/registry";
import type { SessionView } from "../providers/types";
import { fmtMb, groupOf } from "../view";

type Resources = (v: SessionView) => { cpu: number; rssMb: number } | undefined;

export interface StatusBarDeps {
  rows(): SessionView[]; // this Mac's sessions
  accounts: AccountState;
  resources: Resources;
}

/** Creates the item and returns its update: the active login's usage and, with 2+ accounts, its name. */
export function statusBar(kernel: Kernel, { rows, accounts, resources }: StatusBarDeps): () => void {
  const { claudeEnabled } = kernel.config;
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.command = "claudeSessionMonitor.focus";
  item.show();
  kernel.ctx.subscriptions.push(item);
  return () => {
    const act = accounts.file.accounts.length > 1 ? accounts.file.accounts.find((a) => a.id === accounts.file.activeId) : undefined;
    updateStatusBar(
      item,
      rows(),
      resources,
      claudeEnabled() ? accounts.activeUsage() : null,
      claudeEnabled() && act ? { name: activeName(act.email, accounts.file.accounts.map((a) => a.email)), email: act.email } : undefined,
    );
  };
}

function updateStatusBar(
  item: vscode.StatusBarItem,
  views: SessionView[],
  resources: Resources,
  usage: OfficialUsage | null, // the active login's usage
  account?: { name: string; email: string }, // the active login, once 2+ accounts are known
): void {
  const counts = countBuckets(views);
  let waiting = 0;
  let done = 0;
  let background = 0;
  for (const v of views) {
    const g = groupOf(v);
    if (g === "waiting") waiting++;
    else if (g === "done") done++;
    else if (g === "background") background++;
  }
  const segs: string[] = [];
  if (counts.working) segs.push(`$(sync) ${counts.working}`);
  if (waiting) segs.push(`$(bell-dot) ${waiting}`);
  if (done) segs.push(`$(comment) ${done}`);
  if (counts.limited) segs.push(`$(error) ${counts.limited}`);

  // With 2+ accounts name the active login with its 5h gauge; a single login
  // surfaces the gauge once it is worth watching (>= 70%).
  const g5 = usage?.gauges.find((g) => g.key === "session");
  if (account) segs.push(`$(account) ${account.name}${g5 ? ` ${Math.round(g5.pct)}%` : ""}`);
  else if (g5 && g5.pct >= 70) segs.push(`$(dashboard) C ${Math.round(g5.pct)}%`);

  item.text = segs.length ? `$(pulse) ${segs.join("  ")}` : "$(pulse) Agent: no sessions";

  let totalCpu = 0;
  let totalRss = 0;
  for (const v of views) {
    const r = resources(v);
    if (r) {
      totalCpu += r.cpu;
      totalRss += r.rssMb;
    }
  }
  const resLine = totalRss ? `\ntotal: CPU ${Math.round(totalCpu)}% · ${fmtMb(totalRss)}` : "";
  const usageLine =
    (account ? `\nClaude account: ${account.email} (active)` : "") +
    (usage?.gauges.length ? `\nClaude usage: ${usage.gauges.map((g) => `${g.label} ${Math.round(g.pct)}%`).join(" · ")}` : "");
  const providers = countProviders(views);
  item.tooltip = `Agent sessions\nClaude: ${providers.claude} · Codex: ${providers.codex}\nworking: ${counts.working}\nwaiting: ${waiting}\nyour turn: ${done}${background ? `\nin background: ${background}` : ""}\nlimited: ${counts.limited}${resLine}${usageLine}\n(click to open the panel)`;

  if (counts.limited > 0) {
    item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  } else if (waiting > 0) {
    item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  } else {
    item.backgroundColor = undefined;
  }
}
