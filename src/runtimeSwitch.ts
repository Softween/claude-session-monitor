/**
 * Which build of the runtime runs, and the change to another one in a running window: only while nothing
 * the old one does would be cut off, and back again when the new one does not get through its first
 * refresh. A build that failed is not tried a second time.
 */
import type { ActiveRuntime, Build } from "./loadRuntime";

const FIRST_REFRESH_MS = 30_000;
const LAST_WORK_MS = 75_000; // a remote command gets 60 s, then its answer goes out

/** A started build. `stop` takes back everything it registered. */
export interface Started extends ActiveRuntime {
  stop(): void;
}

export interface SwitchDeps {
  start(build: Build): Started; // throws with nothing left behind
  wanted(): Build | string; // the build that should run, or why the one that runs stays
  reject(build: Build, why: string): void; // it failed: no window should take it again
  lost(why: string): void; // neither the new build nor the old one runs
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs a step the change must not stop at; why it failed, or "". */
function attempt(step: () => void): string {
  try {
    step();
    return "";
  } catch (e) {
    return text(e);
  }
}

export class RuntimeSwitch {
  private current: { build: Build; runtime: Started } | undefined;
  private readonly refused = new WeakSet<Build>();
  private changing = false;
  private closed = false;
  private told = "";
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: SwitchDeps, first: Build) {
    this.current = { build: first, runtime: deps.start(first) };
  }

  /** Looks for another build and changes to it. Resolves once that is decided. */
  async check(): Promise<void> {
    const old = this.current;
    if (!old || this.changing || this.closed) return;
    const next = this.deps.wanted();
    if (typeof next === "string") return this.tell(next);
    if (next.id === old.build.id || this.refused.has(next)) return;
    const busy = old.runtime.busy();
    if (busy.length) return this.tell(`${next.version} waits for: ${busy.join(", ")}`);
    this.changing = true;
    try {
      await this.change(old, next);
    } finally {
      this.changing = false;
    }
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.end();
  }

  private async change(old: { build: Build; runtime: Started }, next: Build): Promise<void> {
    const before = old.runtime.failed();
    const began = Date.now();
    const notes = [attempt(() => this.end())];
    const why = await this.trial(next, before);
    if (this.closed) return;
    if (why === undefined) return this.tell([`${old.build.version} -> ${next.version} in ${Date.now() - began} ms`, ...notes].filter(Boolean).join("; "));
    this.refused.add(next);
    await this.lastWork();
    if (this.closed) return;
    notes.push(attempt(() => this.end()), attempt(() => this.deps.reject(next, why)));
    try {
      this.current = { build: old.build, runtime: this.deps.start(old.build) };
    } catch (e) {
      return this.deps.lost(`${next.version} failed (${why}), and so did going back to ${old.build.version}: ${text(e)}`);
    }
    this.tell([`${next.version} failed, back on ${old.build.version}: ${why}`, ...notes].filter(Boolean).join("; "));
  }

  /** Starts `build` and waits for its first refresh; why it must not stay, or undefined. A stage that failed in the old build as well (`before`) is not its fault. */
  private async trial(build: Build, before: readonly string[]): Promise<string | undefined> {
    try {
      const runtime = this.deps.start(build);
      this.current = { build, runtime };
      const late = new Promise<true>((over) => (this.timer = setTimeout(over, FIRST_REFRESH_MS, true)));
      if (await Promise.race([runtime.firstRefresh, late])) return `no first refresh within ${FIRST_REFRESH_MS / 1000} s`;
      await Promise.race([runtime.settled, late]); // work in the background may take longer, only its failures count
      const failed = runtime.failed().filter((stage) => !before.includes(stage));
      return failed.length ? `failed: ${failed.join(", ")}` : undefined;
    } catch (e) {
      return text(e) || "it threw";
    } finally {
      clearTimeout(this.timer);
    }
  }

  /** A build that failed acted all the same: a message it is sending gets its answer, or the sender would send it twice. */
  private async lastWork(): Promise<void> {
    const until = Date.now() + LAST_WORK_MS;
    const busy = (): boolean => {
      try {
        return !!this.current?.runtime.busy().length;
      } catch {
        return false; // broken there too
      }
    };
    while (!this.closed && Date.now() < until && busy()) await new Promise((over) => (this.timer = setTimeout(over, 250)));
  }

  private end(): void {
    const ending = this.current;
    this.current = undefined;
    ending?.runtime.stop();
  }

  /** One log line for each new state, through the build that runs. */
  private tell(msg: string): void {
    if (msg === this.told) return;
    this.told = msg;
    this.current?.runtime.log(`runtime: ${msg}`, "runtime");
  }
}
