import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MachineLink, parsePeer, sharedRow } from "../src/machines";
import { defaultCapabilities, type SessionView } from "../src/providers/types";
import { groupOf } from "../src/view";

const NOW = 1_798_052_600;

function view(over: Partial<SessionView> = {}): SessionView {
  return {
    key: "claude:a1", provider: "claude", sessionId: "a1", title: "WEBSHOP s1 - checkout", bucket: "attention", sub: "your turn", detail: "4m",
    tooltip: "WEBSHOP s1 - checkout\nid: a1", capabilities: defaultCapabilities("claude", { kill: true, transcript: true }), lastActivityMs: (NOW - 60) * 1000,
    stale: false, matchLabels: ["WEBSHOP s1 - checkout"], pid: 42, transcriptPath: "/t/a1.jsonl", model: "claude-opus-5-6", project: "webshop", account: "ann@example.com",
    closing: { kind: "pending", text: "Kapatma: CI" }, closingTiming: { dueMs: (NOW + 600) * 1000, overdue: false }, ...over,
  };
}
const session = (over: object = {}) => ({ sid: "a1", pid: 7, name: "WEBSHOP s1 - checkout", status: "busy", cwd: "/r/shop", intent: "ship it", ...over });
const snap = (over: object = {}) => JSON.stringify({ v: 2, machine: "main", label: "desk", other_label: "rack", ts: NOW - 5, sessions: [session()], ...over });

describe("parsePeer", () => {
  it("keeps an interrupted row of the other Mac in background while that Mac's daemon follows it", () => {
    const cut = view({ sub: "interrupted", closing: undefined, closingTiming: undefined, followed: true });
    const p = parsePeer(snap({ panel: { v: 1, ts: NOW - 8, rows: [sharedRow(cut)] } }), NOW)!;
    expect(groupOf(p.views[0])).toBe("background");
  });

  it("shows the rows of the other Mac's monitor with its name, and no action that needs its processes", () => {
    const p = parsePeer(snap({ panel: { v: 1, ts: NOW - 8, rows: [sharedRow(view({ worksOn: ["rack"] }))] } }), NOW)!;
    expect(p).toMatchObject({ other: "desk", note: "" });
    expect(p.views).toHaveLength(1); // the same session in `sessions` is not a second row
    expect(p.views[0]).toMatchObject({
      key: "claude:a1", title: "WEBSHOP s1 - checkout", machine: "desk", bucket: "attention", model: "claude-opus-5-6", project: "webshop", account: "ann@example.com", worksOn: ["rack"],
      closing: { kind: "pending" }, closingTiming: { dueMs: (NOW + 600) * 1000, overdue: false },
      capabilities: { focus: false, transcript: false, resume: false, kill: false, bulkInput: false },
    });
    expect(p.views[0].pid).toBeUndefined();
    expect(p.views[0].followed).toBeUndefined();
    expect(p.views[0].tooltip).toContain("computer: desk");
  });

  it("leaves out what the other Mac's own panel leaves out, while that panel still writes", () => {
    const empty = session({ sid: "b2", name: "repos-86", status: "idle" }); // a tab nobody wrote in
    const ids = (ts: number): string[] => parsePeer(snap({ sessions: [session(), empty], panel: { v: 1, ts, rows: [sharedRow(view())] } }), NOW)!.views.map((v) => v.sessionId);
    expect(ids(NOW - 8)).not.toContain("b2");
    expect(ids(NOW - 600)).toContain("b2");
  });

  it("falls back to macpair's own list for a session no monitor window wrote", () => {
    const p = parsePeer(snap({ sessions: [session(), session({ sid: "b2", name: "", status: "idle" }), session({ sid: "c3", status: "?" }), session({ sid: "d4", status: "waiting" }), { name: "no id" }] }), NOW)!;
    expect(p.views.map((v) => [v.title, v.bucket, v.sub])).toEqual([
      ["WEBSHOP s1 - checkout", "working", "working"],
      ["session b2", "attention", "your turn"],
      ["WEBSHOP s1 - checkout", "unknown", "unknown"],
      ["WEBSHOP s1 - checkout", "attention", "waiting for you"],
    ]);
    expect(p.views[0].tooltip).toContain("last prompt: ship it");
  });

  it("names a Mac without a label from an older macpair", () => {
    expect(parsePeer(snap({ label: undefined }), NOW)).toMatchObject({ other: "main" });
  });

  it("says that the link is down instead of showing old rows, and forgets a Mac silent for a day", () => {
    const old = parsePeer(snap({ ts: NOW - 600 }), NOW)!;
    expect(old.views).toEqual([]);
    expect(old.note).toMatch(/^desk: no data since \d\d:\d\d, macpair has no connection$/);
    expect(parsePeer(snap({ ts: NOW - 25 * 3600 }), NOW)).toBeNull();
  });

  it("drops malformed input", () => {
    for (const text of ["", "{", "[]", "null", "{}", JSON.stringify({ ts: NOW }), JSON.stringify({ ts: "x", sessions: [] })]) expect(parsePeer(text, NOW)).toBeNull();
    const rows = [null, 3, {}, { provider: "x" }, { provider: "claude", bucket: "nope", sessionId: "z", title: "t" }, { ...sharedRow(view()), closing: { kind: "<b>", text: 1 }, worksOn: [1, null, "rack"] }];
    const p = parsePeer(snap({ sessions: [], panel: { v: 1, rows } }), NOW)!;
    expect(p.views).toHaveLength(1);
    expect(p.views[0].closing).toBeUndefined();
    expect(p.views[0].closingTiming).toBeUndefined();
    expect(p.views[0].worksOn).toEqual(["rack"]);
  });
});

describe("MachineLink", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-machines-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reads nothing without a peer file", async () => {
    expect(await new MachineLink(path.join(dir, "none.json"), path.join(dir, "rows.json")).read(NOW)).toBeNull();
  });

  const link = () => new MachineLink(path.join(dir, "peer.json"), path.join(dir, "rows.json"));
  const put = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };

  it("shows the one Mac of a macpair that writes only peer.json", async () => {
    put("peer.json", snap());
    expect(await link().read(NOW)).toMatchObject({ own: "rack", others: ["desk"], note: "", views: [{ sessionId: "a1", machine: "desk" }] });
    put("peer.json", snap({ other_label: undefined }));
    expect((await link().read(NOW))!.own).toBe("this Mac");
  });

  it("lists every Mac of the peers folder under its own name; one that is away hides nobody", async () => {
    put("peer.json", snap());
    put("peers/main.json", snap({ other_label: undefined }));
    put("peers/m3.json", snap({ machine: "m3", label: "m3", other_label: undefined, sessions: [session({ sid: "b2" })] }));
    put("peers/m4.json", snap({ machine: "m4", label: "m4", other_label: undefined, ts: NOW - 600 }));
    put("peers/gone.json", snap({ machine: "gone", label: "gone", ts: NOW - 25 * 3600 }));
    put("peers/broken.json", "{");
    put("peers/x1.tmp", snap({ label: "half written" }));
    const p = (await link().read(NOW))!;
    expect(p).toMatchObject({ own: "rack", others: ["m3", "m4", "desk"] });
    expect(p.views.map((v) => [v.sessionId, v.machine])).toEqual([["b2", "m3"], ["a1", "desk"]]);
    expect(p.note).toMatch(/^m4: no data since \d\d:\d\d, macpair has no connection$/);
  });

  it("writes this Mac's open sessions at most every 10 s, readable by the owner only", async () => {
    const file = path.join(dir, "panel", "rows.json");
    const link = new MachineLink(path.join(dir, "peer.json"), file);
    await link.write([view(), view({ key: "claude:e", bucket: "ended" }), view({ key: "claude:far", machine: "desk" })], NOW * 1000);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(doc).toMatchObject({ v: 1, ts: NOW });
    expect(doc.rows.map((r: SessionView) => r.key)).toEqual(["claude:a1"]);
    for (const k of ["pid", "transcriptPath", "matchLabels", "capabilities"]) expect(doc.rows[0]).not.toHaveProperty(k);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    await link.write([], NOW * 1000 + 5_000);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).rows).toHaveLength(1);
    await link.write([], NOW * 1000 + 10_000);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).rows).toEqual([]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["rows.json"]); // no temp file left
  });
});
