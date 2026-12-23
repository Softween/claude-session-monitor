import { describe, expect, it } from "vitest";
import {
  autoResumeOn,
  limitedToResume,
  nextReset,
  readOverrides,
  rowAutoResume,
  settledOverrides,
  stillLimited,
  sweepQueue,
  withOverride,
} from "../src/autoResume";
import { defaultCapabilities, type SessionView } from "../src/providers/types";

const NOW = 1_800_000_000_000;

const row = (id: string, over: Partial<SessionView> = {}): SessionView => ({
  key: `claude:${id}`,
  provider: "claude",
  sessionId: id,
  title: id,
  bucket: "working",
  sub: "working",
  detail: "",
  tooltip: "",
  capabilities: defaultCapabilities("claude"),
  lastActivityMs: NOW,
  stale: false,
  matchLabels: [],
  ...over,
});
const limited = (id: string, over: Partial<SessionView> = {}) => row(id, { bucket: "limited", sub: "session limit", resetText: "9pm", ...over });

describe("auto-resume overrides", () => {
  it("reads only well-formed entries younger than 7 days", () => {
    const raw = {
      a: { enabled: true, setAt: NOW - 1000 },
      b: { enabled: false, setAt: NOW - 8 * 24 * 3600_000 },
      c: { enabled: "yes", setAt: NOW },
      d: null,
      e: { enabled: false, setAt: NOW + 3600_000 },
    };
    expect(readOverrides(raw, NOW)).toEqual({ a: { enabled: true, setAt: NOW - 1000 } });
    expect(readOverrides(undefined, NOW)).toEqual({});
    expect(readOverrides([1, 2], NOW)).toEqual({});
  });

  it("sets one session and keeps the newest 500", () => {
    const full = Object.fromEntries(Array.from({ length: 504 }, (_, i) => [`s${i}`, { enabled: i % 2 === 0, setAt: NOW + i }]));
    const o = withOverride(full, "s504", true, NOW + 504);
    expect(Object.keys(o)).toHaveLength(500);
    expect([o.s0, o.s4, o.s5]).toEqual([undefined, undefined, { enabled: false, setAt: NOW + 5 }]);
    expect(withOverride(o, "s504", false, NOW + 999).s504).toEqual({ enabled: false, setAt: NOW + 999 });
  });

  it("drops a choice once its session is listed as not limited, keeps unlisted and limited ones", () => {
    const o = { lim: { enabled: true, setAt: NOW }, back: { enabled: false, setAt: NOW }, gone: { enabled: true, setAt: NOW } };
    expect(settledOverrides(o, [limited("lim"), row("back")])).toEqual({ lim: o.lim, gone: o.gone });
    expect(settledOverrides(o, [limited("lim"), limited("back")])).toBeNull();
    expect(settledOverrides(o, [row("lim", { provider: "codex", key: "codex:lim" })])).toBeNull();
  });
});

describe("who the auto-resume sweep is for", () => {
  const views = [
    limited("on"),
    limited("off"),
    limited("plain"),
    row("working"),
    row("done", { bucket: "attention", sub: "your turn" }),
    row("ended", { bucket: "ended", sub: "ended" }),
    row("codex", { provider: "codex", key: "codex:codex", bucket: "limited", sub: "session limit" }),
    limited("nobulk", { capabilities: defaultCapabilities("claude", { bulkInput: false }) }),
  ];
  const o = { on: { enabled: true, setAt: NOW }, off: { enabled: false, setAt: NOW } };
  const ids = (vs: SessionView[]) => vs.map((v) => v.sessionId);

  it("with the setting on: the limited sessions not switched off, never one the limit did not stop", () => {
    expect(ids(sweepQueue(views, o, true))).toEqual(["on", "plain"]);
    expect(ids(limitedToResume(views, o, true))).toEqual(["on", "plain", "nobulk"]);
  });

  it("with the setting off: only the limited sessions switched on", () => {
    expect(ids(sweepQueue(views, o, false))).toEqual(["on"]);
    expect(ids(limitedToResume(views, o, false))).toEqual(["on"]);
    expect(autoResumeOn(limited("plain"), o, false)).toBe(false);
  });

  it("sweeps at the earliest reset the sessions name, read from when each stopped", () => {
    const at = (h: number, m = 0) => new Date(2026, 11, 20, h, m).getTime();
    const hit = (id: string, resetText: string | undefined, stoppedMs: number) => limited(id, { resetText, lastActivityMs: stoppedMs });
    const two = [hit("a", "1:40pm", at(11, 12)), hit("b", "5pm", at(14, 42))];
    expect(nextReset(two, at(18), at(12))).toBe(at(13, 40));
    expect(nextReset(two, at(18), at(13, 42))).toBe(at(13, 40)); // just passed: still today's, not tomorrow's
    expect(nextReset(two, at(18), at(14, 50))).toBe(at(17)); // long past: the next one
    expect(nextReset([two[0]], at(18), at(14, 50))).toBe(0);
    expect(nextReset([hit("c", undefined, at(11))], at(18), at(12))).toBe(at(18)); // names none: the gauge's
    expect(nextReset([hit("c", undefined, at(11))], undefined, at(12))).toBe(0);
  });

  it("a queued session that continued, closed or left the list is no longer limited", () => {
    expect(stillLimited(views, "plain")).toBe(true);
    expect(stillLimited([row("plain")], "plain")).toBe(false);
    expect(stillLimited(views, "done")).toBe(false);
    expect(stillLimited(views, "gone")).toBe(false);
    expect(stillLimited(views, "codex")).toBe(false);
  });

  it("leaves a session stopped by the weekly limit or a model's own limit alone, also one switched on", () => {
    const dated = { resetText: "Dec 23 at 7am" };
    const mixed = [
      limited("plain", { limitKind: "session" }),
      limited("weekly", { ...dated, sub: "weekly limit", limitKind: "weekly" }),
      limited("model", { ...dated, sub: "Fable limit", limitKind: "model" }),
    ];
    const on = { weekly: { enabled: true, setAt: NOW }, model: { enabled: true, setAt: NOW } };
    expect(ids(limitedToResume(mixed, on, true))).toEqual(["plain"]);
    expect(ids(sweepQueue(mixed, on, true))).toEqual(["plain"]);
    expect(limitedToResume(mixed, on, false)).toEqual([]);
    expect(mixed.map((v) => stillLimited(mixed, v.sessionId))).toEqual([true, false, false]); // hit it before its turn in the sweep
    expect(mixed.map((v) => rowAutoResume(v, on, true, NOW)?.enabled ?? null)).toEqual([true, null, null]);
  });

  it("puts {enabled, at} on limited Claude rows only, at = the scheduled sweep while on", () => {
    expect(rowAutoResume(limited("on"), o, false, NOW + 90_500)).toEqual({ enabled: true, at: Math.floor((NOW + 90_500) / 1000) });
    expect(rowAutoResume(limited("off"), o, true, NOW + 90_500)).toEqual({ enabled: false, at: null });
    expect(rowAutoResume(limited("plain"), o, true, 0)).toEqual({ enabled: true, at: null });
    expect(rowAutoResume(row("working"), o, true, NOW)).toBeNull();
    expect(rowAutoResume(views[6], o, true, NOW)).toBeNull();
  });
});
