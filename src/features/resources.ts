/** CPU and memory of the sessions' processes, sampled every few seconds at the end of a refresh, which does not wait for it. */
import { execFile } from "child_process";
import type { Feature, Kernel } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { PS } from "../remote";
import { parsePsOutput, subtreeTotals } from "../view";

const RES_FRESH_SEC = 12;

interface ResStat {
  cpu: number;
  rssMb: number;
  ts: number;
}

export interface ResourcesFeature extends Feature<{ now: number; allViews: SessionView[] }> {
  fresh(view: SessionView): ResStat | undefined; // the session's last sample, while it is recent
}

/** `sampled` runs after each sample, also when it found nothing. */
export function resourcesFeature(kernel: Kernel, sampled: () => void): ResourcesFeature {
  const cache = new Map<number, ResStat>();
  let lastSample = 0;

  function sample(pids: number[], done: () => void): void {
    if (!pids.length) {
      done();
      return;
    }
    const roots = [...new Set(pids)];
    // One system-wide snapshot per tick (not one `ps -p <pid>` call per session):
    // a session's real footprint includes ~14 MCP-server children plus tool
    // subprocesses, invisible to a single top-level pid sample. subtreeTotals
    // walks the ppid tree from this one snapshot to sum each session's subtree.
    execFile(PS, ["-axo", "pid=,ppid=,pcpu=,rss="], { timeout: 4000 }, (err, stdout) => {
      const now = Date.now() / 1000;
      if (!err && stdout) {
        const rows = parsePsOutput(String(stdout));
        for (const pid of roots) {
          const { cpu, rssMb } = subtreeTotals(rows, pid);
          cache.set(pid, { cpu, rssMb, ts: now });
        }
      }
      for (const [pid, v] of cache) if (now - v.ts > 60) cache.delete(pid);
      done();
    });
  }

  return {
    name: "sampling",
    refresh({ now, allViews }) {
      if (!(now - lastSample > Math.max(1000, kernel.host.configuration().get<number>("resourceSampleMs", 8000)) / 1000)) return; // a setting that is no number: never
      lastSample = now;
      sample(allViews.map((v) => v.pid).filter((p): p is number => !!p), sampled);
    },
    fresh(view) {
      if (!view.pid) return undefined;
      const r = cache.get(view.pid);
      if (!r || Date.now() / 1000 - r.ts > RES_FRESH_SEC) return undefined;
      return r;
    },
  };
}
