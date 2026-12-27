import { describe, expect, it } from "vitest";
import { Dismissals } from "../src/dismissals";
import type { SessionView } from "../src/providers/types";

const DAY = 24 * 3600 * 1000;

/** A global state that keeps what is saved, unless `refuses` is set. */
function store(stored: unknown = []) {
  const state = { saved: stored as { key: string; at: number }[], refuses: false };
  const memento = {
    get: () => state.saved,
    update: async (_key: string, value: { key: string; at: number }[]) => {
      if (state.refuses) throw new Error("disk full");
      state.saved = value;
    },
  };
  return { state, memento: memento as unknown as ConstructorParameters<typeof Dismissals>[0] };
}
const view = (key: string, lastActivityMs: number, bucket = "working") => ({ key, lastActivityMs, bucket }) as unknown as SessionView;
const keys = (views: SessionView[]) => views.map((v) => v.key);

describe("Dismissals", () => {
  it("hides a dismissed session, saves it, and lists it again once it was active since", async () => {
    const { state, memento } = store();
    const dismissals = new Dismissals(memento);
    const at = Date.now();
    await dismissals.dismiss(["claude:a"], at);
    expect(state.saved).toEqual([{ key: "claude:a", at }]);
    expect(keys(dismissals.list([view("claude:a", at), view("claude:b", at)]))).toEqual(["claude:b"]);
    expect(keys(dismissals.list([view("claude:a", at + 501, "ended")]))).toEqual([]); // an ended session stays away
    expect(keys(dismissals.list([view("claude:a", at + 501)]))).toEqual(["claude:a"]);
    expect(dismissals.size).toBe(0);
    await Promise.resolve();
    expect(state.saved).toEqual([]);
  });

  it("changes nothing when it cannot be saved: a new one is listed again, an older one keeps its time", async () => {
    const before = Date.now() - DAY;
    const { state, memento } = store([{ key: "claude:old", at: before }]);
    const dismissals = new Dismissals(memento);
    state.refuses = true;
    await expect(dismissals.dismiss(["claude:new", "claude:old", "claude:new"], Date.now())).rejects.toThrow("disk full");
    state.refuses = false;
    expect(keys(dismissals.list([view("claude:new", before)]))).toEqual(["claude:new"]);
    expect(keys(dismissals.list([view("claude:old", before + 501)]))).toEqual(["claude:old"]); // active after `before`, long before now
  });

  it("reads back only sound entries of the last 30 days", () => {
    const now = Date.now();
    const { memento } = store([{ key: "claude:a", at: now - DAY }, { key: "claude:past", at: now - 31 * DAY }, { key: "claude:ahead", at: now + DAY }, { key: "other:x", at: now }, { at: now }, null]);
    expect(new Dismissals(memento).size).toBe(1);
    expect(new Dismissals(store("broken").memento).size).toBe(0);
  });
});
