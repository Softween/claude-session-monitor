/** CPU and memory of the sessions' processes, and the other Macs their commands work on, sampled every few seconds at the end of a refresh, which does not wait for it. */
import { execFile } from "child_process";
import type { Feature, Kernel } from "../kernel/features";
import type { Peers } from "../machines";
import type { SessionView } from "../providers/types";
import { PS } from "../remote";
import { sshHosts } from "../sshHost";
import { parsePsOutput, subtreeTotals, type PsRow } from "../view";

const RES_FRESH_SEC = 12;

interface ResStat {
  cpu: number;
  rssMb: number;
  ts: number;
  macs: string[]; // the ids of the other Macs a command of it works on
}

/** The process among `roots` that each `ssh` of `rows` runs under, by the pid of that ssh. */
export function sshRoots(rows: readonly PsRow[], roots: readonly number[]): Map<number, number> {
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]));
  const under = new Map<number, number>();
  for (const { pid, name } of rows) {
    if (name !== "ssh") continue;
    let p = parents.get(pid);
    for (let hops = 0; p && !roots.includes(p) && hops < 30; hops++) p = parents.get(p);
    if (p && roots.includes(p)) under.set(pid, p);
  }
  return under;
}

export interface ResourcesFeature extends Feature<{ now: number; allViews: SessionView[]; peer: Pick<Peers, "names"> | null }> {
  fresh(view: SessionView): ResStat | undefined; // the session's last sample, while it is recent
}

/** `sampled` runs after each sample, also when it found nothing. */
export function resourcesFeature(kernel: Kernel, sampled: () => void): ResourcesFeature {
  const cache = new Map<number, ResStat>();
  let lastSample = 0;

  function sample(pids: number[], macs: ReadonlyMap<string, string> | undefined, done: () => void): void {
    if (!pids.length) {
      done();
      return;
    }
    const roots = [...new Set(pids)];
    // One system-wide snapshot per tick (not one `ps -p <pid>` call per session):
    // a session's real footprint includes ~14 MCP-server children plus tool
    // subprocesses, invisible to a single top-level pid sample. subtreeTotals
    // walks the ppid tree from this one snapshot to sum each session's subtree.
    execFile(PS, ["-axo", "pid=,ppid=,pcpu=,rss=,ucomm="], { timeout: 4000 }, (err, stdout) => {
      const now = Date.now() / 1000;
      let ssh = new Map<number, number>();
      if (!err && stdout) {
        const rows = parsePsOutput(String(stdout));
        if (macs?.size) ssh = sshRoots(rows, roots);
        for (const pid of roots) {
          const { cpu, rssMb } = subtreeTotals(rows, pid);
          cache.set(pid, { cpu, rssMb, ts: now, macs: [] });
        }
      }
      for (const [pid, v] of cache) if (now - v.ts > 60) cache.delete(pid);
      if (!ssh.size) return done();
      execFile(PS, ["-ww", "-o", "pid=,etime=,command=", "-p", [...ssh.keys()].join()], { timeout: 4000 }, (_err, listed) => {
        for (const [pid, host] of sshHosts(String(listed ?? ""))) {
          const at = cache.get(ssh.get(pid) ?? 0)?.macs;
          if (macs?.has(host) && at && !at.includes(host)) at.push(host);
        }
        done();
      });
    });
  }

  return {
    name: "sampling",
    refresh({ now, allViews, peer }) {
      if (!(now - lastSample > Math.max(1000, kernel.host.configuration().get<number>("resourceSampleMs", 8000)) / 1000)) return; // a setting that is no number: never
      lastSample = now;
      sample(allViews.map((v) => v.pid).filter((p): p is number => !!p), peer?.names, sampled);
    },
    fresh(view) {
      if (!view.pid) return undefined;
      const r = cache.get(view.pid);
      if (!r || Date.now() / 1000 - r.ts > RES_FRESH_SEC) return undefined;
      return r;
    },
  };
}
