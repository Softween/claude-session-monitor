import { expect, it } from "vitest";
import { ClickCheck, LOOK_FOR_MS, RECHECK_MS, type FrontTab } from "../src/clickCheck";

/** A click on "mine"; `front(ms)` is the tab in front then, `later` what the tab in front holds at the second look. */
async function click(front: (ms: number) => FrontTab | undefined, later?: string, before: FrontTab = old, startedMs?: number) {
  let ms = 0;
  const lines: string[] = [];
  const check = new ClickCheck({ sidOf: () => later, startedMs: () => startedMs, sleep: async (n) => void (ms += n), now: () => 5000 + ms, log: (l) => void lines.push(l) });
  await check.watch("mine", before, () => front(ms));
  return { ...check.counts, ms, lines };
}
const tab = (id: string, sid?: string, named = false, claude = true): FrontTab => ({ tab: id, claude, sid, named });
const old = tab("t0", "other");

it("counts a click that brought the session's tab to the front, once a second look agrees", async () => {
  expect(await click((ms) => (ms > 3000 ? tab("t1", "mine") : old), "mine")).toMatchObject({ right: 1, wrong: 0, ms: 3250 + RECHECK_MS });
  expect(await click(() => tab("t1", "mine"), "third", old, 4000)).toMatchObject({ right: 0, wrong: 1 }); // the record was behind at the first look
  expect(await click(() => tab("t1", undefined, true))).toMatchObject({ right: 1, wrong: 0 }); // its session is not known: by name
});
it("counts a click that showed nothing", async () => {
  const r = await click(() => old);
  expect(r).toMatchObject({ right: 0, wrong: 1, last: { sid: "mine", ts: 20 }, ms: LOOK_FOR_MS });
  expect(r.lines).toEqual(["click: mine was not shown: the tab in front did not change"]);
  const file = tab("f", undefined, false, false);
  expect(await click(() => file, undefined, file)).toMatchObject({ wrong: 1 }); // a file stayed in front
});
it("counts another session's tab only when it still holds that one at the second look", async () => {
  expect(await click(() => tab("t1", "stale"), "mine")).toMatchObject({ right: 1, wrong: 0, ms: LOOK_FOR_MS + RECHECK_MS });
  expect(await click(() => tab("t1", "third"), "third")).toMatchObject({ right: 0, wrong: 1, last: { sid: "mine", ts: 110 } });
  expect(await click(() => tab("t1", "third"), undefined)).toMatchObject({ right: 0, wrong: 0 }); // closed meanwhile
});
it("judges nothing when the conversation was cleared in the tab the click had shown", async () => {
  const cleared = (startedMs?: number) => click(() => tab("t1", "mine"), "new", old, startedMs);
  expect(await cleared(60_000)).toMatchObject({ right: 0, wrong: 0, lines: [] });
  expect(await cleared(undefined)).toMatchObject({ right: 0, wrong: 0 }); // nobody wrote in the new one yet
  expect(await click(() => tab("t1", "new"), "new", old, 6000)).toMatchObject({ right: 0, wrong: 1 }); // the click opened a new conversation instead
});
it("judges nothing when the user went elsewhere or clicked on, or the front tab's session is not known", async () => {
  expect(await click(() => undefined)).toMatchObject({ right: 0, wrong: 0 }); // another build runs the window
  expect(await click(() => tab("f", undefined, false, false))).toMatchObject({ right: 0, wrong: 0 }); // the user opened a file
  const same = tab("t0", undefined, true); // of the same name, and it was in front before the click
  expect(await click(() => same, undefined, same)).toMatchObject({ right: 0, wrong: 0 });
  const unknown = tab("t0");
  expect(await click(() => unknown, undefined, unknown)).toMatchObject({ right: 0, wrong: 0 });
  let wake = (): void => {};
  const check = new ClickCheck({ sidOf: () => undefined, startedMs: () => undefined, sleep: () => new Promise((r) => (wake = r)), now: () => 0, log: () => {} });
  const first = check.watch("mine", old, () => old);
  const go = wake;
  void check.watch("next", old, () => old);
  go();
  await first;
  expect(check.counts).toEqual({ right: 0, wrong: 0 });
});
