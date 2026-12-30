import { expect, it } from "vitest";
import { ClosedTabs, type TabLook } from "../src/closedTabs";
import type { SessionView } from "../src/providers/types";

const NOW = 1_000_000;
const MIN = 60_000;
const view = (sessionId: string, bucket = "attention", lastActivityMs = NOW - MIN): SessionView => ({ provider: "claude", sessionId, bucket, lastActivityMs }) as SessionView;
const [a, b] = [{ tab: "a", label: "One", sid: "A" }, { tab: "b", label: "Two" }];
const look = (tabs: TabLook<string>["tabs"] = [a, b], held: [string, { tab: string }][] = [], pids: [string, number][] = []): TabLook<string> => ({ tabs, held: new Map(held), pids: new Map(pids) });

/** A window whose tab `a` was closed at NOW; `rows`: what was listed until then. */
function closed(rows = [view("A")]) {
  const tabs = new ClosedTabs<string>();
  expect(tabs.add("a", look(), rows, NOW)).toBe(true);
  const shown = (v: SessionView, at = NOW + 1000, now = look([b])): boolean => (tabs.update(now, at), tabs.list([v], at).length > 0);
  return { tabs, shown };
}

it("forgets a closed tab after ten minutes, counted from the end of the turn that was going on", () => {
  const idle = closed();
  expect(idle.shown(view("A"), NOW + 10 * MIN)).toBe(false);
  expect(idle.shown(view("A"), NOW + 10 * MIN + 1)).toBe(true);
  const { shown } = closed([view("A", "working")]);
  for (let at = NOW; at < NOW + 60 * MIN; at += 5 * MIN) expect(shown(view("A", "working", at), at)).toBe(true);
  expect(shown(view("A", "attention", NOW + 56 * MIN), NOW + 60 * MIN)).toBe(false);
  expect(shown(view("A", "attention", NOW + 61 * MIN), NOW + 61 * MIN)).toBe(true);
});

it("goes by the session of the tab, else by the one the list counted for it, and leaves every other row alone", () => {
  const { tabs, shown } = closed();
  expect([shown(view("B")), shown({ ...view("A"), provider: "codex" }), shown(view("A", "ended"))]).toEqual([true, true, true]);
  expect(shown(view("A"))).toBe(false);
  expect(tabs.add("b", look(), [], NOW)).toBe(false); // nobody knows whose it is
  expect(tabs.add("b", look([a, b], [["B", b]]), [], NOW)).toBe(true);
  expect(shown(view("B"))).toBe(false);
});

it("a refresh that was under way when the tab closed does not bring it back", () => {
  expect(closed().shown(view("A"), NOW + 1, look([a, b], [["A", a]]))).toBe(false);
});

it("a tab of the session, or another process of it, does", () => {
  expect(closed().shown(view("A"), NOW + 1, look([b], [["A", b]]))).toBe(true);
  expect(closed().shown(view("A"), NOW + 1, look([b, { tab: "c", label: "Other", sid: "A" }]))).toBe(true);
  expect(closed().shown(view("A"), NOW + 1, look([b, { tab: "c", label: "One" }]))).toBe(true); // moved, not recorded yet
  expect(closed().shown(view("A"), NOW + 1, look([b], [], [["A", 7]]))).toBe(true);
});
