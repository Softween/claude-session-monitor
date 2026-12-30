import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountBadges, codexNames, displayNames, excludedEmails, excludedOf, servesLine, headerChip, loginState, headerGauges, installedPanel, mergePanelAccounts, orderCards, panelAge, panelFresh, poolSummary, quotaEngineLine, readPanel, readQuotaEngine, renderSwitchActivity, renderSwitchBlock, switchInstalled, useTargets, worstGauge, type CardHeader, type SwitchPanel } from "../src/switchPanel";

import { planPrice } from "../src/view";

const NOW = 1_792_200_000_000;
const sec = NOW / 1000;
const hhmm = (t: number) => { const d = new Date(t * 1000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

const full = (over: Partial<SwitchPanel> = {}): SwitchPanel => ({
  v: 1, ts: sec - 30, active: { uuid: "u1", email: "bilal@softween.com" },
  priority: ["esya@example.com", "bilal@softween.com", "bilal@glossgo.com"], paused: false,
  breaker: { open: false, count: 1, max: 4 },
  lastSwitch: { from: "bilal@glossgo.com", to: "bilal@softween.com", ts: sec - 41 * 60, reason: "auto-restore" },
  nextHint: "restore to bilal@softween.com when its peak <= 80 (now 92)",
  accounts: [
    { email: "esya@example.com", rank: 1, needsLogin: true, needsLoginReason: "refresh token revoked" },
    { email: "bilal@softween.com", rank: 2, needsLogin: false, needsLoginReason: null },
  ],
  events: [{ ts: sec - 100, kind: "switch", text: "a -> b (auto-restore)" }],
  ...over,
});

describe("readPanel", () => {
  it("returns null for missing, unparsable and wrong-version files", () => {
    const d = mkdtempSync(join(tmpdir(), "swp-"));
    expect(readPanel(join(d, "none.json"))).toBeNull();
    writeFileSync(join(d, "bad.json"), "{nope");
    expect(readPanel(join(d, "bad.json"))).toBeNull();
    writeFileSync(join(d, "v2.json"), JSON.stringify({ v: 2, ts: 1 }));
    expect(readPanel(join(d, "v2.json"))).toBeNull();
    writeFileSync(join(d, "ok.json"), JSON.stringify(full()));
    expect(readPanel(join(d, "ok.json"))?.active?.email).toBe("bilal@softween.com");
  });
  it("panelAge is seconds and never negative", () => {
    expect(panelAge(full(), NOW)).toBe(30);
    expect(panelAge(full({ ts: sec + 99 }), NOW)).toBe(0);
  });
});

describe("switchInstalled / installedPanel", () => {
  it("reads the panel only while the claude-switch CLI exists: a leftover panel.json alone never counts", () => {
    const d = mkdtempSync(join(tmpdir(), "swp-"));
    const cli = join(d, "claude-switch");
    const file = join(d, "panel.json");
    writeFileSync(file, JSON.stringify(full()));
    expect(switchInstalled(cli)).toBe(false);
    expect(installedPanel(cli, file)).toBeNull();
    writeFileSync(cli, "#!/bin/sh\n");
    expect(switchInstalled(cli)).toBe(true);
    expect(installedPanel(cli, file)?.active?.email).toBe("bilal@softween.com");
  });
});

describe("renderSwitchBlock", () => {
  it("renders line 1 and the hint; the events belong to the Activity tab", () => {
    const h = renderSwitchBlock(full(), NOW);
    expect(h).toContain("claude-switch · bilal@softween.com · #2 · auto<");
    expect(h).not.toContain("breaker");
    expect(h).not.toContain("last:");
    expect(h).toContain("next: restore to bilal@softween.com when its peak &lt;= 80 (now 92)");
    expect(h).not.toContain("Activity");
    expect(h).not.toContain("auto-restore");
    const a = renderSwitchActivity(full(), NOW);
    expect(a?.count).toBe(1);
    expect(a?.html).toContain(`${hhmm(sec - 100)}</span>  a -&gt; b (auto-restore)`);
  });
  it("activity: none while the panel is missing or stale, a muted line when it has no events", () => {
    expect(renderSwitchActivity(null, NOW)).toBeNull();
    expect(renderSwitchActivity(full({ ts: sec - 11 * 60 }), NOW)).toBeNull();
    expect(renderSwitchActivity(full({ events: [] }), NOW)).toEqual({ count: 0, html: '<div class="swevents" data-testid="csm-switch-activity"><div class="swline sw-muted">No claude-switch activity yet</div></div>' });
  });
  it("offline line: a recent network failure with no reading after it", () => {
    const off = (last: number) => full({ health: { offline: { count1h: 3, last } } });
    const h = renderSwitchBlock(off(sec - 60), NOW, sec - 71 * 60);
    expect(h).toContain('data-testid="csm-switch-offline"');
    expect(h).toContain(`offline: usage API unreachable (last try ${hhmm(sec - 60)}) · last reading 71 min ago`);
    expect(renderSwitchBlock(off(sec - 60), NOW)).toContain(`(last try ${hhmm(sec - 60)})</div>`); // no reading yet
    expect(renderSwitchBlock(off(sec - 60), NOW, sec - 30)).not.toContain("offline"); // read after the failure: back online
    expect(renderSwitchBlock(off(sec - 16 * 60), NOW, sec - 71 * 60)).not.toContain("offline"); // failure too old
    expect(renderSwitchBlock(full(), NOW, sec - 71 * 60)).not.toContain("offline"); // no health block (older CLI)
  });
  it("shows PAUSED and omits the rank when unknown", () => {
    expect(renderSwitchBlock(full({ paused: true }), NOW)).toContain("#2 · PAUSED<");
    expect(renderSwitchBlock(full({ active: { email: "x@y.z" } }), NOW)).toContain("claude-switch · x@y.z · auto<");
  });
  it("shows no data for a missing or stale file", () => {
    expect(renderSwitchBlock(null, NOW)).toContain("claude-switch: no data (file missing)");
    const stale = renderSwitchBlock(full({ ts: sec - 11 * 60 }), NOW);
    expect(stale).toContain("claude-switch: no data (11 min old)");
    expect(stale).not.toContain("Activity");
    expect(panelFresh(full(), NOW)).toBe(true);
    expect(panelFresh(full({ ts: sec - 11 * 60 }), NOW)).toBe(false);
    expect(panelFresh(null, NOW)).toBe(false);
  });
  it("filters kinds, orders newest first, truncates to 8, mutes offline and ratelimit", () => {
    const kinds = ["info", "kept", "debug", "switch", "restore", "needsLogin", "cleared", "error", "rollback", "paused", "resumed", "offline", "ratelimit"];
    const events = kinds.map((kind, i) => ({ ts: sec - 1000 + i * 10, kind, text: `ev-${kind}` }));
    const a = renderSwitchActivity(full({ events }), NOW);
    expect(a?.count).toBe(8);
    const h = a?.html ?? "";
    for (const k of ["info", "kept", "debug"]) expect(h).not.toContain(`ev-${k}<`);
    expect(h).toContain("ev-ratelimit<");
    expect(h.indexOf("ev-ratelimit")).toBeLessThan(h.indexOf("ev-offline"));
    expect(h).not.toContain("ev-switch<");
    expect(h).toContain("sw-ratelimit sw-muted");
    expect(h).toContain("sw-offline sw-muted");
    expect(h).not.toContain("sw-error sw-muted");
  });
  it("escapes event text", () => {
    const h = renderSwitchActivity(full({ events: [{ ts: sec, kind: "error", text: "<b>x</b>" }] }), NOW)?.html ?? "";
    expect(h).not.toContain("<b>x");
    expect(h).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("card helpers", () => {
  const g = (label: string, pct: number | null, resetMs: number | null = null) => ({ label, pct, resetMs });
  const card = (name: string, used: number[], hdr: Partial<CardHeader> = {}, provider = "claude", plan = "$25 Team Standard") => ({
    provider, plan, hdr: { name, chip: "ready", gauges: used.map((pct) => ({ label: "x", short: "x", pct, hot: false })), ...hdr } as CardHeader,
  });
  const names = (cards: ReturnType<typeof card>[]) => orderCards(cards, planPrice).map((c) => c.hdr.name);
  it("orders by the room left: the fullest gauge decides, the active login has no place of its own", () => {
    const active = (pct: number) => card("active", [31, pct], { chip: "active" });
    const others = [card("a", [5, 95]), card("b", [6, 43]), card("c", [30, 18]), card("d", [0], {}, "claude", "$200 Max")];
    expect(names([active(93), ...others])).toEqual(["d", "c", "b", "active", "a"]);
    expect(names([active(35), ...others])).toEqual(["d", "c", "active", "b", "a"]); // the next update has other figures
  });
  it("then a login without figures, the full ones by their reset, those that need a login or are blocked", () => {
    const full = (name: string, resetMs?: number) => card(name, [100], { chip: "exhausted", resetMs }, "claude", "$200 Max");
    expect(names([
      card("login", [1], { chip: "login" }), card("blocked", [0], { chip: "blocked" }), full("when?"), full("in 3 days", 3), full("tomorrow", 1),
      card("active, full", [100], { chip: "active", exhausted: true, resetMs: 2 }), card("no figures", []), card("nearly full", [99]),
    ])).toEqual(["nearly full", "no figures", "tomorrow", "active, full", "in 3 days", "when?", "blocked", "login"]);
  });
  it("equal room: the dearer plan, then claude-switch's rank, then as they came", () => {
    expect(names([card("x", [10]), card("second", [10], { rank: 2 }), card("first", [10], { rank: 1 }), card("max", [10], {}, "claude", "$200 Max"), card("y", [10])])).toEqual(["max", "first", "second", "x", "y"]);
  });
  it("Codex after Claude, the skipped logins at the very bottom", () => {
    expect(names([card("skipped", [0], { chip: "excluded", excluded: true }), card("Codex b", [11], {}, "codex"), card("Codex a", [2], {}, "codex"), card("full", [100], { chip: "exhausted" })])).toEqual(["full", "Codex a", "Codex b", "skipped"]);
  });
  it("names are local parts, with the domain when local parts collide", () => {
    expect(displayNames(["a@x.com", "b@y.com"])).toEqual(["a", "b"]);
    expect(displayNames(["bilal@softween.com", "bilal@glossgo.com", "esya@example.com"])).toEqual(["bilal@softween", "bilal@glossgo", "esya"]);
  });
  it("worst gauge is the highest percent, label without the window", () => {
    expect(worstGauge([g("Session (5h)", 30), g("Weekly (7d)", 71), g("x", null)])).toEqual({ label: "Weekly", pct: 71 });
    expect(worstGauge([g("a", null)])).toBeUndefined();
    expect(worstGauge([])).toBeUndefined();
  });
  it("header gauges: session, weekly, then scoped in arrival order; omits missing; hot from 90", () => {
    const out = headerGauges([g("Weekly · Fable", 100), g("Weekly (7d)", 71), g("Weekly · Opus", 89.9), g("Session (5h)", 27), g("x", null)]);
    expect(out).toEqual([
      { label: "Session", short: "S", pct: 27, hot: false },
      { label: "Weekly", short: "W", pct: 71, hot: false },
      { label: "Fable", short: "F", pct: 100, hot: true },
      { label: "Opus", short: "O", pct: 89.9, hot: false },
    ]);
    expect(headerGauges([g("Session (5h)", 90), g("Weekly · Fable", 5)]).map((x) => [x.label, x.hot])).toEqual([["Session", true], ["Fable", false]]);
    expect(headerGauges([])).toEqual([]);
  });
  it("header gauges drop the session once the all-models weekly is full (that session cannot be used)", () => {
    expect(headerGauges([g("Session (5h)", 14), g("Weekly (7d)", 100), g("Weekly · Fable", 29)]).map((x) => x.label)).toEqual(["Weekly", "Fable"]);
    expect(headerGauges([g("Session (5h)", 14), g("Weekly (7d)", 99), g("Weekly · Fable", 100)]).map((x) => x.label)).toEqual(["Session", "Weekly", "Fable"]);
  });
  it("pool row: a login whose weekly is full stays out of the session column", () => {
    const card = (gs: ReturnType<typeof g>[]) => ({ provider: "claude", plan: "$125 Team Premium", hdr: { name: "x", ...headerChip({ active: false, loginNeeded: false, gauges: gs }), gauges: headerGauges(gs) } });
    const pool = poolSummary([card([g("Session (5h)", 14), g("Weekly (7d)", 100)]), card([g("Session (5h)", 0), g("Weekly (7d)", 99)]), card([g("Session (5h)", 100), g("Weekly (7d)", 50)])], planPrice);
    expect(pool?.gauges.find((x) => x.label === "Session")?.pct).toBe(50); // (0 + 100) / 2, the 14% of the weekly-full login left out
  });
  it("Codex rows: one is just Codex, several name their login", () => {
    expect(codexNames(["Codex"])).toEqual(["Codex"]);
    expect(codexNames(["Codex · ana@x.com", "Codex · ben@y.com"])).toEqual(["Codex ana", "Codex ben"]);
    expect(codexNames(["Codex", "Codex · ~/.codex-2"])).toEqual(["Codex", "Codex ~/.codex-2"]); // the main login's email is unknown
  });
  it("header gauges handle Codex session and weekly", () => {
    expect(headerGauges([g("Weekly (7d)", 12), g("Session (5h)", 3)]).map((x) => x.label)).toEqual(["Session", "Weekly"]);
  });
  it("chip precedence: active (login needed and exhaustion noted) > login > exhausted > ready", () => {
    const base = { active: false, loginNeeded: false, gauges: [g("s", 10)] };
    expect(headerChip(base)).toEqual({ chip: "ready" });
    expect(headerChip({ ...base, active: true })).toEqual({ chip: "active" });
    expect(headerChip({ ...base, active: true, loginNeeded: true })).toEqual({ chip: "active", loginNeeded: true });
    expect(headerChip({ ...base, active: true, loginNeeded: true, gauges: [g("s", 100, 5000)] })).toEqual({ chip: "active", loginNeeded: true, exhausted: true, resetMs: 5000 });
    expect(headerChip({ ...base, active: true, gauges: [g("s", 100, 5000), g("w", 100, 9000)] })).toEqual({ chip: "active", exhausted: true, resetMs: 9000 });
    expect(headerChip({ ...base, loginNeeded: true, gauges: [g("s", 100, 5000)] })).toEqual({ chip: "login" });
    expect(headerChip({ ...base, gauges: [g("s", 100, 5000), g("w", 100, 9000), g("f", 40, 99999)] })).toEqual({ chip: "exhausted", resetMs: 9000 });
    expect(headerChip({ ...base, gauges: [g("s", 99, 5000)] })).toEqual({ chip: "ready" });
  });
  it("pool row: plan-price weighted share per column, ready count, Codex and skipped logins left out", () => {
    const card = (plan: string | null, active: boolean, gs: ReturnType<typeof g>[], extra: { provider?: string; excluded?: boolean; loginNeeded?: boolean } = {}) => ({
      provider: extra.provider ?? "claude", plan,
      hdr: { name: "x", ...headerChip({ active, loginNeeded: !!extra.loginNeeded, gauges: gs, excluded: extra.excluded }), gauges: headerGauges(gs) },
    });
    const cards = [
      card("$200 Max", true, [g("Session (5h)", 40), g("Weekly (7d)", 90), g("Weekly · Fable", 10)]),
      card("$200 Max", false, [g("Weekly (7d)", 100, 9000), g("Weekly · Fable", 30)]), // exhausted, no session reading
      card("$25 Team Standard", false, [g("Session (5h)", 0), g("Weekly (7d)", 20)]), // no Fable gauge
      card("$125 Team Premium", false, [g("Session (5h)", 80), g("Weekly (7d)", 0)], { loginNeeded: true }),
      card("$200 Max", false, [g("Weekly (7d)", 0)], { excluded: true }), // skipped: out of the pool
      card(null, false, [g("Weekly (7d)", 100)], { provider: "codex" }), // Codex: out of the pool
    ];
    expect(poolSummary(cards, planPrice)).toEqual({
      ready: 2, total: 4, price: 550, weighted: true,
      gauges: [
        { label: "Session", short: "S", pct: 51.4, hot: false }, // (40*200 + 0*25 + 80*125) / 350: only logins with a session reading
        { label: "Weekly", short: "W", pct: 70, hot: false }, // (90*200 + 100*200 + 20*25 + 0*125) / 550
        { label: "Fable", short: "F", pct: 20, hot: false }, // (10*200 + 30*200) / 400
      ],
    });
  });
  it("pool row: equal weights when a plan price is unknown; none below two Claude logins", () => {
    const card = (plan: string | null, pct: number) => ({ provider: "claude", plan, hdr: { name: "x", chip: "ready" as const, gauges: headerGauges([g("Weekly (7d)", pct)]) } });
    expect(poolSummary([card("$200 Max", 100), card(null, 0)], planPrice)).toMatchObject({ weighted: false, price: 0, gauges: [{ label: "Weekly", pct: 50, hot: false }] });
    expect(poolSummary([card("$200 Max", 95), card("$200 Max", 85)], planPrice)?.gauges[0]).toMatchObject({ pct: 90, hot: true });
    expect(poolSummary([card("$200 Max", 50)], planPrice)).toBeUndefined();
  });
});

describe("skip box (accounts claude-switch excludes)", () => {
  const g = (label: string, pct: number | null, resetMs: number | null = null) => ({ label, pct, resetMs });
  const p = full({
    accounts: [
      { email: "esya@example.com", rank: 1, excluded: true },
      { email: "bilal@softween.com", rank: 2, excluded: false },
      { email: "bilal@glossgo.com", rank: 3 }, // older CLI: no excluded key
    ],
  });
  it("chip: a non-active excluded account is 'excluded' over login, exhausted and ready; the active one stays 'active' with the flag", () => {
    const base = { active: false, loginNeeded: false, gauges: [g("s", 10)] };
    expect(headerChip({ ...base, excluded: true })).toEqual({ chip: "excluded", excluded: true });
    expect(headerChip({ ...base, excluded: true, loginNeeded: true, gauges: [g("s", 100, 5000)] })).toEqual({ chip: "excluded", excluded: true });
    expect(headerChip({ ...base, active: true, excluded: true, gauges: [g("s", 100, 5000)] })).toEqual({ chip: "active", exhausted: true, resetMs: 5000, excluded: true });
    expect(headerChip({ ...base, excluded: false })).toEqual({ chip: "ready", excluded: false });
    expect(headerChip({ ...base, excluded: false, gauges: [g("s", 100, 5000)] })).toEqual({ chip: "exhausted", resetMs: 5000, excluded: false });
    expect(headerChip({ ...base, excluded: false, loginNeeded: true })).toEqual({ chip: "login", excluded: false });
    expect(headerChip(base)).toEqual({ chip: "ready" }); // not listed by claude-switch: no flag, so no skip box
  });
  it("excludedOf: true or false for listed accounts (a missing key is false), undefined when the panel does not list the email", () => {
    expect(excludedOf(p, "esya@example.com")).toBe(true);
    expect(excludedOf(p, "bilal@softween.com")).toBe(false);
    expect(excludedOf(p, "bilal@glossgo.com")).toBe(false);
    expect(excludedOf(p, "who@example.com")).toBeUndefined();
    expect(excludedOf(null, "esya@example.com")).toBeUndefined();
  });
  it("servesLine: by the account's model lines; undefined when unlisted, never read or on an older CLI", () => {
    const q = full({ accounts: [{ email: "g@x.com", lines: ["fable", "mythos", "opus"] }, { email: "s@x.com", lines: ["fable", "opus"] }, { email: "n@x.com", lines: null }, { email: "o@x.com" }] });
    expect(servesLine(q, "g@x.com", "mythos")).toBe(true);
    expect(servesLine(q, "s@x.com", "mythos")).toBe(false);
    expect(servesLine(q, "n@x.com", "mythos")).toBeUndefined();
    expect(servesLine(q, "o@x.com", "mythos")).toBeUndefined();
    expect(servesLine(q, "who@x.com", "mythos")).toBeUndefined();
    expect(servesLine(null, "g@x.com", "mythos")).toBeUndefined();
  });
  it("useTargets leaves excluded accounts out; excludedEmails lists them lower-cased", () => {
    expect(useTargets(p)).toEqual(["bilal@softween.com", "bilal@glossgo.com"]);
    expect(useTargets(full({ accounts: [] }))).toEqual([]);
    expect(useTargets(null)).toEqual([]);
    expect([...excludedEmails(full({ accounts: [{ email: "Esya@Example.com", excluded: true }, { email: "b@x.com" }, { email: "c@x.com", excluded: false }] }))]).toEqual(["esya@example.com"]);
    expect(excludedEmails(null).size).toBe(0);
  });
});

describe("loginState (claude-switch is the truth for the accounts it lists)", () => {
  const p = full({
    accounts: [
      { email: "a@x.com", needsLogin: true, needsLoginReason: "login expired" },
      { email: "b@x.com", needsLogin: false, blocked: "billing" },
      { email: "c@x.com", needsLogin: false, blocked: null },
    ],
  });
  it("a listed account takes claude-switch's login flag and block reason, not the extension's stale registry flag", () => {
    expect(loginState(p, "a@x.com", false)).toEqual({ loginNeeded: true });
    expect(loginState(p, "b@x.com", true)).toEqual({ loginNeeded: false, blocked: "billing" });
    expect(loginState(p, "c@x.com", true)).toEqual({ loginNeeded: false });
  });
  it("an unlisted account or no panel keeps the registry flag", () => {
    expect(loginState(p, "who@x.com", true)).toEqual({ loginNeeded: true });
    expect(loginState(null, "a@x.com", false)).toEqual({ loginNeeded: false });
  });
  it("chip: a blocked account shows 'blocked' over login, exhausted and ready; excluded still wins; active keeps 'active'", () => {
    const g = (label: string, pct: number | null, resetMs: number | null = null) => ({ label, pct, resetMs });
    const base = { active: false, loginNeeded: false, gauges: [g("s", 100, 5000)] };
    expect(headerChip({ ...base, blocked: "billing", loginNeeded: true, excluded: false })).toEqual({ chip: "blocked", blocked: "billing", excluded: false });
    expect(headerChip({ ...base, blocked: "billing", excluded: true })).toEqual({ chip: "excluded", excluded: true });
    expect(headerChip({ ...base, active: true, blocked: "billing" })).toEqual({ chip: "active", exhausted: true, resetMs: 5000 });
  });
});

describe("mergePanelAccounts", () => {
  const U1 = "11111111-1111-1111-1111-111111111111", U2 = "22222222-2222-2222-2222-222222222222";
  it("adds missing panel accounts (identity only), keeps the rest and the active id", () => {
    const f = { v: 1 as const, accounts: [{ id: U1, email: "a@x.com", lastSeenTs: 5 }], activeId: U1 };
    const p = full({ accounts: [{ uuid: U1, email: "a@x.com" }, { uuid: U2, email: "b@x.com" }, { email: "nouuid@x.com" }, { uuid: "bad", email: "c@x.com" }] });
    const out = mergePanelAccounts(f, p);
    expect(out.accounts).toEqual([{ id: U1, email: "a@x.com", lastSeenTs: 5 }, { id: U2, email: "b@x.com", lastSeenTs: 0 }]);
    expect(out.activeId).toBe(U1);
    expect(JSON.stringify(out)).not.toMatch(/token/i);
    expect(f.accounts).toHaveLength(1);
  });
  it("returns the same object when nothing is missing", () => {
    const f = { v: 1 as const, accounts: [{ id: U1, email: "a@x.com", lastSeenTs: 5 }] };
    expect(mergePanelAccounts(f, full({ accounts: [{ uuid: U1, email: "a@x.com" }] }))).toBe(f);
    expect(mergePanelAccounts(f, null)).toBe(f);
  });
});

describe("accountBadges", () => {
  it("gives rank and login-needed reason", () => {
    expect(accountBadges(full(), "esya@example.com")).toEqual({ rank: 1, loginNeeded: "refresh token revoked" });
    expect(accountBadges(full(), "bilal@softween.com")).toEqual({ rank: 2 });
  });
  it("falls back to priority order and handles unknown or no panel", () => {
    expect(accountBadges(full(), "bilal@glossgo.com")).toEqual({ rank: 3 });
    expect(accountBadges(full(), "who@example.com")).toEqual({});
    expect(accountBadges(null, "x")).toEqual({});
  });
});

describe("quota engine line", () => {
  it("shows the level, the measured headroom and the effect", () => {
    const h = renderSwitchBlock(full(), NOW, undefined, { level: 0, at: sec - 300, m: 1.26 });
    expect(h).toContain(">quota · normal (0) · pool carries 1.26x today&#39;s pace · effort as set</div>");
    expect(h).toContain('data-testid="csm-quota-engine"');
    expect(quotaEngineLine({ level: 2, at: sec, m: 2.4 }, NOW)).toContain("plenty (+2) · pool carries 2.40x today&#39;s pace · effort +1, Fable on");
    expect(quotaEngineLine({ level: 2, at: sec, m: 2.4 }, NOW)).toContain("sw-q-up");
    const tight = quotaEngineLine({ level: -1, at: sec, m: 0.8 }, NOW);
    expect(tight).toContain("tight (-1) · today&#39;s pace would stop us · main model Opus");
    expect(tight).toContain("sw-q-tight");
    expect(quotaEngineLine({ level: 1, at: sec, m: null }, NOW)).toContain("spare (+1) · pace not measured yet · effort +1");
  });
  it("hides when missing or over an hour old", () => {
    expect(quotaEngineLine(null, NOW)).toBe("");
    expect(quotaEngineLine({ level: 1, at: sec - 3601, m: 1.6 }, NOW)).toBe("");
    expect(renderSwitchBlock(full(), NOW)).not.toContain("quota");
  });
  it("reads the engine file, null when missing or malformed", () => {
    const d = mkdtempSync(join(tmpdir(), "qe-"));
    writeFileSync(join(d, "ok.json"), JSON.stringify({ level: 1, at: sec, m: 1.6, why: "x" }));
    writeFileSync(join(d, "bad.json"), "{nope");
    writeFileSync(join(d, "nolevel.json"), JSON.stringify({ at: sec }));
    expect(readQuotaEngine(join(d, "ok.json"))?.m).toBe(1.6);
    expect(readQuotaEngine(join(d, "bad.json"))).toBeNull();
    expect(readQuotaEngine(join(d, "nolevel.json"))).toBeNull();
    expect(readQuotaEngine(join(d, "missing.json"))).toBeNull();
  });
});
