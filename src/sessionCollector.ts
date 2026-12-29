/**
 * The refresh loop's Claude session list (collectSessions) with its reads off
 * the extension host's main thread: hook records, transcript stats and
 * settings.json come through fs.promises, a hook record is read again only
 * when it changed (readHookStatuses), and a transcript is parsed only when its
 * stat changed, then just its new bytes (parseTranscriptTail), with a turn of
 * the event loop between parses every SLICE_MS (a window's first refresh parses
 * them all). The caller runs one collection at a time
 * (refreshGate.singleFlight). No vscode import.
 */
import * as fs from "fs";
import { performance } from "perf_hooks";
import {
  MONITOR_DIR,
  SETTINGS_FILE,
  collectSessions,
  parseEffortSettings,
  parseTranscriptTail,
  readHookStatuses,
  readMoves,
  type Move,
  sessionCandidates,
  type CollectOpts,
  type HookCache,
  type SessionView,
  type TxInfo,
} from "./core";
import { BusyClock } from "./health";
import { readOwners, remoteSessions } from "./remoteTabs";
import type { LiveSession } from "./wakeTabs";

const SLICE_MS = 8;

/** collectSessions' options, less the state and reads the collector owns. */
export type CollectInput = Omit<CollectOpts, "hookStatuses" | "moved" | "remote" | "txCache" | "effortSettings" | "readTx" | "exists"> & {
  remoteTabs?: readonly LiveSession[]; // the running sessions with `remote`
  movesElsewhere?: ReadonlyMap<string, Move>; // what the other Macs say of theirs, by session id
};

export interface CollectorFiles {
  monitorDir: string;
  settings: string;
  movedDir?: string; // default: relay's
  ownersDir?: string; // default: remote-tab's
}

export class SessionCollector {
  private readonly txCache = new Map<string, TxInfo>();
  private readonly hookCache: HookCache = new Map();

  constructor(private readonly files: CollectorFiles = { monitorDir: MONITOR_DIR, settings: SETTINGS_FILE }) {}

  /** The sessions to show. Every await goes through `clock`, so it counts the main-thread time. */
  async collect(opts: CollectInput, clock = new BusyClock()): Promise<SessionView[]> {
    const [hooks, settings] = await clock.wait(
      Promise.all([readHookStatuses(this.files.monitorDir, this.hookCache), fs.promises.readFile(this.files.settings, "utf8").catch(() => "")]),
    );
    const candidates = sessionCandidates(hooks, opts.extraTranscripts);
    const paths = [...new Set(candidates.values())].filter((p): p is string => !!p);
    const [statted, moved, owners] = await clock.wait(
      Promise.all([
        Promise.all(paths.map(async (p) => [p, await fs.promises.stat(p).catch(() => null)] as const)),
        readMoves(candidates.keys(), this.files.movedDir),
        readOwners(candidates.keys(), this.files.ownersDir),
      ]),
    );
    const stats = new Map(statted);
    let slice = performance.now();
    for (const [p, st] of stats) {
      const prev = this.txCache.get(p);
      if (!st || (prev && prev.mtimeMs === st.mtimeMs && prev.sizeBytes === st.size)) continue;
      try {
        this.txCache.set(p, parseTranscriptTail(p, prev, st));
      } catch {
        continue; // collectSessions parses it again and reports the error for its session alone
      }
      if (performance.now() - slice >= SLICE_MS) {
        await clock.wait(new Promise<void>((resolve) => setImmediate(resolve)));
        slice = performance.now();
      }
    }
    const remote = remoteSessions(opts.remoteTabs ?? [], owners);
    const elsewhere = [...(opts.movesElsewhere ?? [])].filter(([sid]) => remote.has(sid));
    return collectSessions({
      ...opts,
      hookStatuses: hooks,
      moved: new Map([...moved, ...elsewhere]),
      remote,
      txCache: this.txCache,
      effortSettings: parseEffortSettings(settings),
      readTx: (p, prev) => parseTranscriptTail(p, prev, stats.get(p) ?? null),
      exists: (p) => !!stats.get(p),
    });
  }

  /** Forgets the parsed transcripts, so the next collection parses each one again. */
  forget(): void {
    this.txCache.clear();
  }
}
