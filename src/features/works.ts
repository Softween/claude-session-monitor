/** The Works tab: the plans the live sessions work on, rebuilt every few seconds from the session rows (works.ts). */
import * as vscode from "vscode";
import type { Feature } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { groupOf } from "../view";
import { WorksReader, type WorkSessionInput, type WorksPayload } from "../works";

const WORKS_EVERY_SEC = 10;

const workInputs = (views: readonly SessionView[]): WorkSessionInput[] =>
  views.map((v) => ({
    key: v.key,
    title: v.title,
    live: groupOf(v) !== "ended",
    working: groupOf(v) === "working",
    cwd: v.cwd,
    transcriptPath: v.transcriptPath,
    planRefs: v.planRefs,
  }));

export function worksFeature(show: (payload: WorksPayload) => void): Feature<{ now: number; allViews: SessionView[] }> {
  const reader = new WorksReader();
  let lastTick = 0;
  return {
    name: "works",
    refresh({ now, allViews }) {
      if (now - lastTick < WORKS_EVERY_SEC) return;
      lastTick = now;
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      show(reader.build(workInputs(allViews), folders, Date.now()));
    },
  };
}
