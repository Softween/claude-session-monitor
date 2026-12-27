/** dismissals.ts - the sessions the user removed from the list, kept for 30 days in the extension's global state. */
import type * as vscode from "vscode";
import type { SessionView } from "./providers/types";
import { groupOf } from "./view";

const KEY = "dismissedSessionsV2";
const TTL_MS = 30 * 24 * 3600 * 1000;
const MAX = 5000;

export class Dismissals {
  private readonly dismissed = new Map<string, number>(); // session key -> when (epoch ms)

  constructor(private readonly store: Pick<vscode.Memento, "get" | "update">) {
    const stored = store.get<Array<{ key: string; at: number }>>(KEY, []);
    const now = Date.now();
    if (!Array.isArray(stored)) return;
    for (const entry of stored.slice(-MAX)) {
      if (
        entry &&
        typeof entry.key === "string" &&
        /^(claude|codex):/.test(entry.key) &&
        entry.key.length <= 256 &&
        typeof entry.at === "number" &&
        entry.at > now - TTL_MS &&
        entry.at < now + 60_000
      ) {
        this.dismissed.set(entry.key, entry.at);
      }
    }
  }

  get size(): number {
    return this.dismissed.size;
  }

  /** `views` without the dismissed ones; a dismissed session that was active again since is listed again. */
  list(views: SessionView[]): SessionView[] {
    let changed = false;
    for (const v of views) {
      const at = this.dismissed.get(v.key);
      if (at != null && groupOf(v) !== "ended" && v.lastActivityMs > at + 500) {
        this.dismissed.delete(v.key);
        changed = true;
      }
    }
    if (changed) void this.persist();
    return this.dismissed.size ? views.filter((v) => !this.dismissed.has(v.key)) : views;
  }

  /** Dismisses the sessions `keys`; rejects with none of them dismissed when that cannot be saved. */
  async dismiss(keys: readonly string[], at: number): Promise<void> {
    const before = new Map(keys.map((key) => [key, this.dismissed.get(key)]));
    for (const key of keys) this.dismissed.set(key, at);
    try {
      await this.persist();
    } catch (error) {
      for (const [key, was] of before) {
        if (was == null) this.dismissed.delete(key);
        else this.dismissed.set(key, was);
      }
      throw error;
    }
  }

  private async persist(): Promise<void> {
    const cutoff = Date.now() - TTL_MS;
    for (const [key, at] of this.dismissed) {
      if (at < cutoff) this.dismissed.delete(key);
    }
    if (this.dismissed.size > MAX) {
      const keep = [...this.dismissed].sort((a, b) => b[1] - a[1]).slice(0, MAX);
      this.dismissed.clear();
      for (const [key, at] of keep) this.dismissed.set(key, at);
    }
    await this.store.update(
      KEY,
      [...this.dismissed].map(([key, at]) => ({ key, at })),
    );
  }
}
