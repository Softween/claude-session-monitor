// Runs the real Usage Limits webview script (an inline <script> inside a TS
// template string, invisible to tsc) against a stub DOM, so a missing render
// helper fails here instead of leaving the panel on "Waiting for usage-limit data".
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { planPrice } from "../src/view";
import { allBadges, displayNames, headerChip, orderCards, poolSummary, renderSwitchActivity, renderSwitchBlock, headerGauges, type CardHeader, type SwitchPanel } from "../src/switchPanel";
import { accountView, parseCedarEmber } from "../src/resets";

function webviewScript(): string {
  const src = readFileSync(join(__dirname, "..", "src", "webview", "limitsHtml.ts"), "utf8");
  const marker = src.indexOf("Waiting for usage-limit");
  const open = src.indexOf("<script", marker);
  const start = src.indexOf(">", open) + 1;
  const end = src.indexOf("</script>", start);
  if (marker < 0 || open < 0 || end < 0) throw new Error("limits webview script not found");
  return src.slice(start, end).replace(/\$\{[^}]*\}/g, "0").replace(/\\`/g, "`");
}

interface Harness {
  root: { innerHTML: string }; send: (data: unknown) => void; posted: unknown[]; click: (attr: string, value: string) => void; key: (attr: string, value: string, k: string) => void;
  clickOn: (target: unknown) => void; change: (attr: string, value: string, checked: boolean) => void;
}
type Handler = (ev: any) => void;

function mount(): Harness {
  const handlers: Record<string, Handler> = {};
  const posted: unknown[] = [];
  const root = { innerHTML: "", addEventListener: (t: string, fn: Handler) => { handlers[t] = fn; } };
  let onMessage: ((e: { data: unknown }) => void) | null = null;
  const sandbox = {
    document: { getElementById: () => root, documentElement: {} },
    window: { addEventListener: (_t: string, fn: (e: { data: unknown }) => void) => { onMessage = fn; } },
    acquireVsCodeApi: () => ({ postMessage: (m: unknown) => { posted.push(m); }, getState: () => ({}), setState: () => undefined }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    setInterval: () => 0,
    Date,
    Math,
    String,
    console,
  };
  vm.runInNewContext(webviewScript(), sandbox);
  if (!onMessage) throw new Error("webview registered no message listener");
  const send = onMessage as (e: { data: unknown }) => void;
  const target = (attr: string, value: string) => ({ dataset: { [attr]: value }, classList: { contains: () => false }, parentElement: null });
  return {
    root, posted, send: (data) => send({ data }),
    click: (attr, value) => handlers.click({ target: target(attr, value), currentTarget: root }),
    key: (attr, value, k) => handlers.keydown({ key: k, target: target(attr, value), preventDefault: () => undefined }),
    clickOn: (t) => handlers.click({ target: t, currentTarget: root }),
    change: (attr, value, checked) => handlers.change({ target: { ...target(attr, value), checked } }),
  };
}

const gauge = (key: string, label: string, pct: number) => ({ key, label, pct, resetMs: Date.now() + 3_600_000 });

describe("Usage Limits webview", () => {
  it("renders one card per account with a bar row per gauge, badges and notes", () => {
    const h = mount();
    const session = gauge("session", "Session (5h)", 30);
    const fable = gauge("weekly-fable", "Weekly · Fable", 42);
    h.send({
      type: "update", ts: Date.now() / 1000, official: true, accounts: [{ id: "a" }, { id: "b" }], eta: null,
      tokens: { fiveHour: 1e6, sevenDay: 5e7 }, models: [],
      providers: [
        { id: "c:a", provider: "claude", label: "one@example.com", plan: "$100 Max", active: true, best: true, official: true,
          ts: Date.now() / 1000, note: "usage API rate-limited, retrying in 48s", accountId: "a", gauges: [session, fable], cols: { session, fable } },
        { id: "c:b", provider: "claude", label: "two@example.com", plan: "$200 Max", active: false, official: true, loginNeeded: true,
          ts: Date.now() / 1000, note: "token expired, last-known data; log in once to refresh", accountId: "b",
          gauges: [gauge("session", "Session (5h)", 0)], cols: { session: gauge("session", "Session (5h)", 0), fable: gauge("weekly-fable", "Weekly · Fable", 3) } },
        { id: "codex", provider: "codex", label: "Codex", plan: "$100 Pro Lite", active: false, official: true, ts: Date.now() / 1000, note: null,
          gauges: [gauge("primary", "Session", 0), gauge("secondary", "Weekly", 13)] },
      ],
    });
    const html = h.root.innerHTML;
    expect(html.match(/class="card"/g)).toHaveLength(3);
    expect((html.match(/class="bar"/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(html).toContain("one@example.com");
    expect(html).toContain("two@example.com");
    expect(html).toContain('class="clogin">login');
    expect(html).toContain('class="adot"');
    expect(html).toContain("42%");
    expect(html).toContain("13%");
    expect(html).toContain("rate-limited");
    expect(html).toContain("Rotate");
  });

  it("renders the undecorated single-account payload without a decorated cols field", () => {
    const h = mount();
    h.send({ type: "update", ts: Date.now() / 1000, official: true, gauges: [gauge("session", "Session (5h)", 12)], usageNote: null });
    expect(h.root.innerHTML).toContain("12%");
    expect(h.root.innerHTML).toContain("csm-account-row");
  });

  it("injects the claude-switch block above the cards (legacy cards without a fresh panel flag)", () => {
    const h = mount();
    const now = Date.now();
    const panel: SwitchPanel = {
      v: 1, ts: now / 1000, active: { email: "one@example.com" }, priority: ["two@example.com", "one@example.com"],
      paused: false, nextHint: "hold",
      accounts: [{ email: "two@example.com", rank: 1, needsLogin: true, needsLoginReason: "refresh revoked" }],
      events: [{ ts: now / 1000, kind: "switch", text: "a -> b (auto)" }],
    };
    const session = gauge("session", "Session (5h)", 30);
    h.send({
      type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [],
      switchHtml: renderSwitchBlock(panel, now), switchActivity: renderSwitchActivity(panel, now), switchBadges: allBadges(panel),
      providers: [
        { id: "c:a", provider: "claude", label: "Claude · one@example.com", active: true, official: true, ts: now / 1000, note: null, gauges: [session] },
        { id: "c:b", provider: "claude", label: "Claude · two@example.com", active: false, official: true, ts: now / 1000, note: null, gauges: [session] },
      ],
    });
    const html = h.root.innerHTML;
    expect(html.indexOf("claude-switch")).toBeLessThan(html.indexOf("one@example.com</span>"));
    expect(html).not.toContain("a -&gt; b (auto)"); // on the Activity tab
    expect(html).toContain('data-testid="csm-tab-activity"><span class="tl">Activity</span><span class="tn">1</span></button>');
    expect(html).toContain("#2</span>");
    expect(html).toContain("login needed (refresh revoked)");
  });

  it("fresh panel: ordered collapsible headers, toggling, Use this account, no Rotate or name-switch", () => {
    const h = mount();
    const now = Date.now();
    const panel: SwitchPanel = {
      v: 1, ts: now / 1000, active: { email: "bilal@softween.com" }, priority: ["bilal@glossgo.com", "bilal@softween.com"],
      paused: false, nextHint: "hold",
      accounts: [{ email: "bilal@glossgo.com", rank: 1 }, { email: "bilal@softween.com", rank: 2 }],
      events: [{ ts: now / 1000, kind: "switch", text: "a -> b (auto)" }],
    };
    const full = { ...gauge("session", "Session (5h)", 100), resetMs: Date.now() + 3_600_000 };
    const week = gauge("weekly", "Weekly (7d)", 60);
    const raw = [
      { id: "codex", provider: "codex", label: "Codex", active: false, official: true, ts: now / 1000, note: null, gauges: [week] },
      { id: "claude:s", provider: "claude", label: "Claude · bilal@softween.com", email: "bilal@softween.com", accountId: "s", active: true, official: true, ts: now / 1000, note: null, gauges: [gauge("session", "Session (5h)", 20), week] },
      { id: "claude:g", provider: "claude", label: "Claude · bilal@glossgo.com", email: "bilal@glossgo.com", accountId: "g", active: false, official: true, ts: now / 1000, note: null, gauges: [full, week] },
    ];
    const names = displayNames(["bilal@glossgo.com", "bilal@softween.com"]);
    const providers = orderCards(raw.map((p) => {
      const rank = p.email === "bilal@glossgo.com" ? 1 : p.email === "bilal@softween.com" ? 2 : undefined;
      const hdr: CardHeader = {
        ...(rank ? { rank } : {}), name: p.provider === "codex" ? "Codex" : names[p.email === "bilal@glossgo.com" ? 0 : 1],
        ...headerChip({ active: p.active, loginNeeded: false, gauges: p.gauges }), gauges: headerGauges(p.gauges),
      };
      return { ...p, hdr };
    }), planPrice);
    h.send({
      type: "update", ts: now / 1000, official: true, accounts: [{ id: "s" }, { id: "g" }], eta: null, tokens: null, models: [],
      switchHtml: renderSwitchBlock(panel, now), switchActivity: renderSwitchActivity(panel, now), switchBadges: allBadges(panel), panelFresh: true,
      ui: { tab: "accounts", expandedAccounts: {} }, useEmails: ["bilal@glossgo.com", "bilal@softween.com"], providers,
    });
    let html = h.root.innerHTML;
    expect(html).not.toContain("Rotate");
    expect(html).not.toContain("data-switch=");
    expect(html.indexOf("bilal@softween</span>")).toBeLessThan(html.indexOf("bilal@glossgo</span>")); // 60% used before a full one
    expect(html.indexOf("bilal@glossgo</span>")).toBeLessThan(html.indexOf(">Codex</span>"));
    expect(html).toContain("full · 1h");
    expect(html).toContain('<span class="hg hot"><span class="gl">Session</span><span class="gs">S</span> 100%<i class="hgb"><b style="width:100%"></b></i></span><span class="hg"><span class="gl">Weekly</span><span class="gs">W</span> 60%');
    expect(html).toContain('<span class="lhc">Session</span><span class="lhc">Weekly</span>'); // one column header for the table
    expect(html).toContain('<span class="gnil" title="no Session limit reported for this account">–</span><span class="hg">'); // Codex has no Session: its Weekly stays in the Weekly column
    expect(html).toContain('aria-expanded="true"'); // the active card
    expect((html.match(/data-toggle=/g) ?? [])).toHaveLength(3);
    expect((html.match(/class="bar"/g) ?? []).length).toBe(2); // only the active card body
    expect(html).not.toContain("Use this account");
    expect(html).not.toContain("csm-switch-activity"); // on the Activity tab

    h.click("toggle", "claude:g");
    html = h.root.innerHTML;
    expect((html.match(/class="bar"/g) ?? []).length).toBe(4);
    expect(html).toContain("Use this account");
    expect(h.posted).toContainEqual({ type: "setUi", key: "expandedAccounts", value: { "claude:g": true } });
    h.key("toggle", "claude:s", "Enter");
    expect((h.root.innerHTML.match(/class="bar"/g) ?? []).length).toBe(2);
    expect(h.posted).toContainEqual({ type: "setUi", key: "expandedAccounts", value: { "claude:g": true, "claude:s": false } });

    h.click("use", "bilal@glossgo.com");
    expect(h.posted).toContainEqual({ type: "useAccount", email: "bilal@glossgo.com", at: expect.any(Number) });
    expect(h.posted.some((m) => (m as { type: string }).type === "switchAccount")).toBe(false);

    h.click("tab", "activity");
    html = h.root.innerHTML;
    expect(h.posted).toContainEqual({ type: "setUi", key: "tab", value: "activity" });
    expect(html).toContain("a -&gt; b (auto)");
    expect(html).toContain('class="ltab active" aria-selected="true" data-tab="activity"');
    expect(html.indexOf("csm-switch-block")).toBeLessThan(html.indexOf("csm-switch-activity"));
    expect(html).not.toContain('data-testid="csm-account-row"');
    h.click("tab", "accounts");
    expect(h.root.innerHTML.match(/data-testid="csm-account-row"/g)).toHaveLength(3);
    expect(h.root.innerHTML).not.toContain("csm-switch-activity");
  });
  it("active login: marked active even when exhausted, no Use button; Use shows Switching… until the host's result", () => {
    const now = Date.now();
    const full = { ...gauge("session", "Session (5h)", 100), resetMs: now + 3_600_000 };
    const card = (email: string, id: string, active: boolean, gauges: ReturnType<typeof gauge>[]) => ({
      id: `claude:${id}`, provider: "claude", label: `Claude · ${email}`, email, accountId: id, active, official: true, ts: now / 1000, note: null, gauges,
      hdr: { name: email.split("@")[0], ...headerChip({ active, loginNeeded: false, gauges }), gauges: headerGauges(gauges) } as CardHeader,
    });
    const base = {
      type: "update", ts: now / 1000, official: true, accounts: [{ id: "s" }, { id: "b" }], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {},
      panelFresh: true, ui: { expandedAccounts: { "claude:b": true } }, useEmails: ["ben@example.com", "ana@example.com"],
    };
    const before = [card("ben@example.com", "s", true, [full]), card("ana@example.com", "b", false, [gauge("session", "Session (5h)", 0)])];
    const after = [card("ben@example.com", "s", false, [full]), card("ana@example.com", "b", true, [gauge("session", "Session (5h)", 0)])];
    const row = (h: Harness, email: string) => h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${email}"`)) ?? "";

    const h = mount();
    h.send({ ...base, providers: before });
    expect(row(h, "ben@example.com")).toContain('class="adot"');
    expect(row(h, "ben@example.com")).toContain("active · exhausted · 1h");
    expect(row(h, "ben@example.com")).not.toContain("Use this account");
    expect(row(h, "ana@example.com")).toContain('data-use="ana@example.com"');
    expect(row(h, "ana@example.com")).toContain(">ready</span>");

    h.click("use", "ana@example.com");
    const msg = h.posted.find((m) => (m as { type: string }).type === "useAccount") as { email: string; at: number };
    expect(msg).toEqual({ type: "useAccount", email: "ana@example.com", at: expect.any(Number) });
    expect(row(h, "ana@example.com")).toContain('disabled aria-busy="true" data-testid="csm-use-account">Switching…</button>');
    expect(row(h, "ana@example.com")).not.toContain("data-use=");
    h.click("use", "ana@example.com"); // a second click while switching posts nothing
    expect(h.posted.filter((m) => (m as { type: string }).type === "useAccount")).toHaveLength(1);
    h.send({ ...base, providers: before, usePending: "ana@example.com" }); // a tick while the CLI runs
    expect(row(h, "ana@example.com")).toContain("Switching…");

    h.send({ ...base, providers: after, useResult: { email: "ana@example.com", at: msg.at, ok: true, text: "active: ana@example.com (Max)" } });
    expect(h.root.innerHTML).toContain('data-testid="csm-use-result">Switched to ana@example.com</div>');
    expect(row(h, "ana@example.com")).toContain('<span class="adot" title="active login"></span><span class="chst"><span class="chip" title="active">active</span>');
    expect(row(h, "ana@example.com")).not.toContain("Use this account");
    expect(row(h, "ana@example.com")).not.toContain("Switching…");
    expect(row(h, "ben@example.com")).toContain("full · 1h");
    expect(row(h, "ben@example.com")).not.toContain('class="adot"');

    // A reloaded webview learns the running switch from the host, then shows the CLI's error text.
    const r = mount();
    r.send({ ...base, providers: before, usePending: "ana@example.com" });
    expect(row(r, "ana@example.com")).toContain("Switching…");
    r.send({ ...base, providers: before, useResult: { email: "ana@example.com", at: 1, ok: false, text: "claude-switch: vault for ana@example.com has no oauthAccount" } });
    expect(r.root.innerHTML).toContain('class="useres err" role="status" data-testid="csm-use-result">Could not switch to ana@example.com: claude-switch: vault for ana@example.com has no oauthAccount</div>');
    expect(row(r, "ana@example.com")).toContain('data-use="ana@example.com" data-testid="csm-use-account">Use this account</button>');
  });

  it("active login that claude-switch flags as needing a login shows both states in its chip", () => {
    const now = Date.now();
    const mk = (name: string, active: boolean, loginNeeded: boolean, gauges: ReturnType<typeof gauge>[]) => ({
      id: `claude:${name}`, provider: "claude", label: `Claude · ${name}@x.com`, email: `${name}@x.com`, accountId: name, active, official: true, ts: now / 1000, note: null, gauges,
      hdr: { name, ...headerChip({ active, loginNeeded, gauges }), gauges: headerGauges(gauges) } as CardHeader,
    });
    const base = {
      type: "update", ts: now / 1000, official: true, accounts: [{ id: "ana" }, { id: "ben" }], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {},
      panelFresh: true, ui: { expandedAccounts: {} }, useEmails: [],
    };
    const row = (h: Harness, name: string) => h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${name}@x.com"`)) ?? "";
    const ok = [gauge("session", "Session (5h)", 20)];
    const full = [{ ...gauge("session", "Session (5h)", 100), resetMs: now + 3_600_000 }];

    const h = mount();
    h.send({ ...base, providers: [mk("ana", true, true, ok), mk("ben", false, true, ok)] });
    expect(row(h, "ana")).toContain('<span class="adot" title="active login"></span><span class="chst"><span class="chip login" title="active · login needed">active · login needed</span>');
    expect(row(h, "ben")).toContain('<span class="chip login">login needed</span>');
    h.send({ ...base, providers: [mk("ana", true, true, full), mk("ben", false, false, ok)] });
    expect(row(h, "ana")).toContain('">active · login needed · exhausted · 1h');
    h.send({ ...base, providers: [mk("ana", true, false, ok), mk("ben", false, false, ok)] });
    expect(row(h, "ana")).toContain('<span class="adot" title="active login"></span><span class="chst"><span class="chip" title="active">active</span>');
  });

  it("hides the Tokens row and Models block unless showTokenStats is set", () => {
    const base = {
      type: "update", ts: Date.now() / 1000, official: true, accounts: [], eta: null,
      tokens: { fiveHour: 1e6, sevenDay: 5e7 }, models: [{ name: "Opus", tokens: 5e7, pct: 100, cost: null }],
      providers: [{ id: "c:a", provider: "claude", label: "one@example.com", active: true, official: true, ts: Date.now() / 1000, note: null, gauges: [gauge("session", "Session (5h)", 30)] }],
    };
    const off = mount();
    off.send(base);
    expect(off.root.innerHTML).not.toContain("Tokens");
    expect(off.root.innerHTML).not.toContain("Models, 7d share");
    const on = mount();
    on.send({ ...base, showTokenStats: true });
    expect(on.root.innerHTML).toContain("Tokens");
    expect(on.root.innerHTML).toContain("Models, 7d share");
  });

  it("renders 8 Claude accounts + Codex as 9 collapsed headers and one expanded active card", () => {
    const h = mount();
    const now = Date.now();
    const mkHdr = (name: string, active: boolean, g: ReturnType<typeof gauge>[]): CardHeader => ({ name, ...headerChip({ active, loginNeeded: false, gauges: g }), gauges: headerGauges(g) });
    const providers = Array.from({ length: 8 }, (_, n) => {
      const g = [gauge("session", "Session (5h)", 10 * n), gauge("weekly", "Weekly (7d)", 5 * n)];
      const email = `acct${n}@example.com`;
      return { id: `claude:${n}`, provider: "claude", label: `Claude · ${email}`, email, accountId: String(n), active: n === 3, official: true, ts: now / 1000, note: null, gauges: g, hdr: mkHdr(`acct${n}`, n === 3, g) };
    });
    const cg = [gauge("primary", "Session", 0)];
    providers.push({ id: "codex", provider: "codex", label: "Codex", email: "Codex", accountId: "", active: false, official: true, ts: now / 1000, note: null, gauges: cg, hdr: mkHdr("Codex", false, cg) });
    h.send({
      type: "update", ts: now / 1000, official: true, accounts: providers.slice(0, 8).map((p) => ({ id: p.accountId })), eta: null, tokens: null, models: [],
      panelFresh: true, ui: { expandedAccounts: {} }, useEmails: [], providers,
    });
    const html = h.root.innerHTML;
    expect(html.match(/data-toggle=/g)).toHaveLength(9);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(8);
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(html.match(/class="cbody"/g)).toHaveLength(1);
    expect(html.match(/class="bar"/g)).toHaveLength(2);
  });

  it("plan price tags lead each row; with the same room left the rows run from the costliest plan down, then by claude-switch rank", () => {
    const h = mount();
    const now = Date.now();
    const panel: SwitchPanel = {
      v: 1, ts: now / 1000, active: { email: "a@x.com" }, paused: false, nextHint: "hold",
      accounts: [{ email: "a@x.com", rank: 1 }, { email: "b@x.com", rank: 2 }, { email: "c@x.com", rank: 3 }, { email: "d@x.com", rank: 4 }],
    };
    const g = [gauge("session", "Session (5h)", 10)];
    const mk = (id: string, plan: string | null) => ({ id: `claude:${id}`, provider: "claude", label: `Claude · ${id}@x.com`, email: `${id}@x.com`, accountId: id, plan, active: id === "a", official: true, ts: now / 1000, note: null, gauges: g });
    const raw = [mk("a", "$25 Team Standard"), mk("b", "$125 Team Premium"), mk("c", "$200 Max"), mk("d", "$125 Team Premium")];
    const providers = orderCards(raw.map((p) => ({
      ...p, hdr: { name: p.accountId, rank: panel.accounts?.find((a) => a.email === p.email)?.rank, ...headerChip({ active: p.active, loginNeeded: false, gauges: g }), gauges: headerGauges(g) } as CardHeader,
    })), planPrice);
    expect(providers.map((p) => p.accountId)).toEqual(["c", "b", "d", "a"]);
    h.send({ type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {}, panelFresh: true, ui: { expandedAccounts: {} }, useEmails: [], providers });
    const html = h.root.innerHTML;
    expect(html).toContain('<span class="ptag phi" title="$200 Max / month" data-testid="csm-account-plan">$200</span>');
    expect(html).toContain('<span class="ptag pmid" title="$125 Team Premium / month" data-testid="csm-account-plan">$125</span>');
    expect(html).toContain('<span class="ptag plo" title="$25 Team Standard / month" data-testid="csm-account-plan">$25</span>');
    expect(html.indexOf("$200</span>")).toBeLessThan(html.indexOf("$125</span>"));
    expect(html.lastIndexOf("$125</span>")).toBeLessThan(html.indexOf("$25</span>"));
  });

  it("a plan without a price fits its column, an empty cell says why, and a cut exhausted chip keeps its time in the title", () => {
    const h = mount();
    const now = Date.now();
    const mk = (id: string, provider: string, plan: string, g: ReturnType<typeof gauge>[]) => ({
      id, provider, label: id, plan, active: false, official: true, ts: now / 1000, note: null, gauges: g,
      hdr: { name: id, ...headerChip({ active: false, loginNeeded: false, gauges: g }), gauges: headerGauges(g) } as CardHeader,
    });
    const spent = [gauge("session", "Session (5h)", 99), { ...gauge("weekly", "Weekly (7d)", 100), resetMs: now + 3_600_000 }];
    const providers = [
      mk("a", "claude", "Team", spent), mk("b", "claude", "Team", [gauge("weekly", "Weekly (7d)", 68)]),
      mk("c", "codex", "Business Premium", [gauge("weekly", "Weekly (7d)", 12)]), mk("d", "claude", "Enterprise", [gauge("session", "Session (5h)", 1)]),
    ];
    h.send({ type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {}, panelFresh: true, ui: { expandedAccounts: {} }, useEmails: [], providers });
    const html = h.root.innerHTML;
    expect(html).toContain('title="Business Premium">Biz</span>');
    expect(html).toContain('title="Enterprise">Ent</span>');
    expect(html).toContain('title="Team">Team</span>');
    expect(html).toContain('<span class="gnil" title="Session is not usable until the weekly limit resets">–</span>');
    expect(html).toContain('<span class="gnil" title="no Session limit reported for this account">–</span>');
    expect(html).toMatch(/<span class="chip" title="exhausted · (1h|59m)[^"]*">full · /);
  });

  it("closes the account table with an 'all' row: summed price, ready count and the pool's share per column", () => {
    const now = Date.now();
    const mk = (id: string, plan: string, active: boolean, g: ReturnType<typeof gauge>[]) => ({
      id: `claude:${id}`, provider: "claude", label: `Claude · ${id}@x.com`, email: `${id}@x.com`, accountId: id, plan, active, official: true, ts: now / 1000, note: null, gauges: g,
      hdr: { name: id, ...headerChip({ active, loginNeeded: false, gauges: g }), gauges: headerGauges(g) } as CardHeader,
    });
    const providers = [
      mk("a", "$200 Max", true, [gauge("session", "Session (5h)", 40), gauge("weekly", "Weekly (7d)", 95)]),
      mk("b", "$200 Max", false, [gauge("weekly", "Weekly (7d)", 100)]),
      mk("c", "$25 Team Standard", false, [gauge("session", "Session (5h)", 0), gauge("weekly", "Weekly (7d)", 0)]),
    ];
    const base = { type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {}, panelFresh: true, ui: { expandedAccounts: {} }, useEmails: [], providers };
    const h = mount();
    h.send({ ...base, pool: poolSummary(providers, planPrice) });
    const html = h.root.innerHTML;
    const pool = html.slice(html.indexOf('data-testid="csm-account-pool"'));
    expect(html.lastIndexOf('data-testid="csm-account-row"')).toBeLessThan(html.indexOf('data-testid="csm-account-pool"'));
    expect(pool).toContain('data-testid="csm-pool-price">$425</span>');
    expect(pool).toContain('data-testid="csm-pool-ready">2/3 ready</span>');
    expect(pool).toContain('title="2 of 3 Claude logins can take work now (Codex and skipped logins left out). Columns: share of the whole pool already used, each login weighted by its plan price."');
    expect(pool).toContain('<span class="hg"><span class="gl">Session</span><span class="gs">S</span> 36%'); // (40*200 + 0*25) / 225
    expect(pool).toContain('<span class="hg hot"><span class="gl">Weekly</span><span class="gs">W</span> 92%'); // (95*200 + 100*200 + 0*25) / 425
    const off = mount();
    off.send(base);
    expect(off.root.innerHTML).not.toContain("csm-account-pool");
  });

  it("account header lists every gauge with a percentage, omitting missing ones", () => {
    const h = mount();
    const now = Date.now();
    const mk = (id: string, gauges: ReturnType<typeof gauge>[]) => {
      const p = { id, provider: "claude", label: `Claude · ${id}@x.com`, email: `${id}@x.com`, accountId: id, active: false, official: true, ts: now / 1000, note: null, gauges };
      return { ...p, hdr: { name: id, ...headerChip({ active: false, loginNeeded: false, gauges }), gauges: headerGauges(gauges) } as CardHeader };
    };
    h.send({
      type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {}, panelFresh: true,
      ui: { expandedAccounts: {} }, useEmails: [],
      providers: [mk("full", [gauge("session", "Session (5h)", 27), gauge("weekly", "Weekly (7d)", 71), gauge("weekly-fable", "Weekly · Fable", 95)]), mk("two", [gauge("session", "Session (5h)", 10), gauge("weekly-fable", "Weekly · Fable", 20)])],
    });
    const spans = (id: string) => {
      const row = h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${id}@x.com"`)) ?? "";
      return row.match(/<span class="hg[^"]*">/g) ?? [];
    };
    expect(spans("full")).toHaveLength(3);
    expect(spans("two")).toHaveLength(2);
    expect(h.root.innerHTML).toContain(">Session</span><span class=\"gs\">S</span> 27%");
    expect(h.root.innerHTML).toContain("71%");
    expect(spans("full")[2]).toContain("hot");
  });

  it("an old reading shows ~ before its percentages and its age in the header: active login over 2 min, other accounts over 10 min", () => {
    const h = mount();
    const now = Date.now();
    const mk = (id: string, active: boolean, ageS: number) => {
      const gauges = [gauge("session", "Session (5h)", 83), gauge("weekly", "Weekly (7d)", 40)];
      const p = { id, provider: "claude", label: `Claude · ${id}@x.com`, email: `${id}@x.com`, accountId: id, active, official: true, ts: now / 1000 - ageS, note: null, gauges };
      return { ...p, hdr: { name: id, ...headerChip({ active, loginNeeded: false, gauges }), gauges: headerGauges(gauges) } as CardHeader };
    };
    h.send({
      type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {}, panelFresh: true,
      ui: { expandedAccounts: {} }, useEmails: [],
      providers: [mk("hot", true, 12 * 60), mk("live", true, 30), mk("calm", false, 5 * 60), mk("cold", false, 15 * 60)],
    });
    const row = (id: string) => h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${id}@x.com"`)) ?? "";
    expect(row("hot")).toContain('<span class="cold num" title="');
    expect(row("hot")).toContain(">12m ago</span>");
    expect(row("hot").indexOf("12m ago")).toBeLessThan(row("hot").indexOf(">active</span>")); // a narrow row keeps the first of the two; the dot says active too
    expect(row("hot")).toContain("</span> ~83%");
    expect(row("hot")).toMatch(/<span class="p num" style="color:[^"]*">~83%<\/span>/);
    expect(row("live")).not.toContain("ago</span>");
    expect(row("live")).not.toContain("~");
    expect(row("calm")).not.toContain("ago</span>");
    expect(row("calm")).not.toContain("~");
    expect(row("cold")).toContain(">15m ago</span>");
    expect(row("cold").indexOf(">ready</span>")).toBeLessThan(row("cold").indexOf("15m ago"));
    expect(row("cold")).toContain("</span> ~40%");
  });

  it("mythos mark: shown beside the name of an account whose model list serves Mythos, absent otherwise", () => {
    const now = Date.now();
    const ok = [gauge("session", "Session (5h)", 20)];
    const mk = (name: string, mythos: boolean) => ({
      id: `claude:${name}`, provider: "claude", label: `Claude · ${name}@x.com`, email: `${name}@x.com`, accountId: name, active: false, official: true, ts: now / 1000, note: null, gauges: ok,
      hdr: { name, ...headerChip({ active: false, loginNeeded: false, excluded: false, gauges: ok }), ...(mythos ? { mythos: true } : {}), gauges: headerGauges(ok) } as CardHeader,
    });
    const h = mount();
    h.send({ type: "update", ts: now / 1000, official: true, accounts: [{ id: "gl" }, { id: "sw" }], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {},
      panelFresh: true, ui: {}, providers: [mk("gl", true), mk("sw", false)], useEmails: [] });
    const row = (name: string) => h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${name}@x.com"`)) ?? "";
    expect(row("gl")).toContain('gl <span class="mythos" title="Mythos available on this account" data-testid="csm-account-mythos">✦</span></span>');
    expect(row("sw")).not.toContain("mythos");
  });

  it("skip box: ticked for excluded accounts, outside the toggle header; a change posts setExcluded, never toggles the card and holds until the panel agrees, a failure or 20 s", () => {
    const now = Date.now();
    const ok = [gauge("session", "Session (5h)", 20)];
    const mk = (name: string, active: boolean, excluded: boolean | undefined) => ({
      id: `claude:${name}`, provider: "claude", label: `Claude · ${name}@x.com`, email: `${name}@x.com`, accountId: name, active, official: true, ts: now / 1000, note: null, gauges: ok,
      hdr: { name, ...headerChip({ active, loginNeeded: false, excluded, gauges: ok }), gauges: headerGauges(ok) } as CardHeader,
    });
    const codex = { id: "codex", provider: "codex", label: "Codex", email: "Codex", active: false, official: true, ts: now / 1000, note: null, gauges: ok,
      hdr: { name: "Codex", ...headerChip({ active: false, loginNeeded: false, gauges: ok }), gauges: headerGauges(ok) } as CardHeader };
    const base = {
      type: "update", ts: now / 1000, official: true, accounts: [{ id: "ana" }, { id: "esya" }, { id: "zed" }], eta: null, tokens: null, models: [], switchHtml: "", switchBadges: {},
      panelFresh: true, ui: { expandedAccounts: { "claude:esya": true } },
    };
    // esya excluded or not; zed is a Claude login claude-switch does not list (no excluded flag)
    const state = (esya: boolean, ana = false) => ({
      ...base, providers: [mk("ana", true, ana), mk("esya", false, esya), mk("zed", false, undefined), codex],
      useEmails: ["ana@x.com", ...(esya ? [] : ["esya@x.com"]), "zed@x.com"],
    });
    const row = (h: Harness, name: string) => h.root.innerHTML.split('data-testid="csm-account-row"').find((r) => r.includes(`title="Claude · ${name}@x.com"`)) ?? "";
    const box = (h: Harness, name: string) => row(h, name).match(/<input type="checkbox"[^>]*>/)?.[0] ?? "";
    const hdr = (h: Harness, name: string) => row(h, name).match(/<div class="chdr[^"]*"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? "";
    const skips = (h: Harness) => h.posted.filter((m) => (m as { type: string }).type === "setExcluded") as { email: string; excluded: boolean; at: number }[];

    const h = mount();
    h.send(state(true));
    expect(hdr(h, "esya")).toContain('<div class="chdr excl" role="button"');
    expect(hdr(h, "esya")).toContain('<span class="chip">excluded</span>');
    expect(hdr(h, "esya")).not.toContain("skip");
    expect(row(h, "esya")).toContain('<div class="chrow"><div class="chdr excl"');
    expect(row(h, "esya")).toContain('</div><label class="skipbox" title="Skip: claude-switch never switches to this account. Untick to use it again.">');
    expect(box(h, "esya")).toContain('data-skip="esya@x.com"');
    expect(box(h, "esya")).toContain('data-testid="csm-account-skip" checked>');
    expect(row(h, "esya")).toContain('class="cbody"'); // expanded, yet no Use button for an excluded account
    expect(row(h, "esya")).not.toContain("Use this account");
    expect(hdr(h, "ana")).toContain('<div class="chdr" role="button"');
    expect(box(h, "ana")).not.toContain("checked");
    expect(box(h, "zed")).toBe("");
    expect(h.root.innerHTML.match(/data-testid="csm-account-skip"/g)).toHaveLength(2); // ana + esya: not zed, not Codex

    // the active login can be excluded too: it stays active, dimmed, until claude-switch moves off it
    h.send(state(true, true));
    expect(hdr(h, "ana")).toContain('<div class="chdr excl"');
    expect(hdr(h, "ana")).toContain('<span class="adot" title="active login"></span><span class="chst"><span class="chip" title="active · excluded">active · excluded</span>');
    expect(box(h, "ana")).toContain("checked");

    // neither a click on the box or its label nor Space/Enter on the box reaches a data-toggle ancestor
    const toggler = { dataset: { toggle: "claude:esya" }, classList: { contains: () => false }, parentElement: null };
    const label = { dataset: {}, classList: { contains: (c: string) => c === "skipbox" }, parentElement: toggler };
    const input = { dataset: { skip: "esya@x.com" }, classList: { contains: () => false }, parentElement: label };
    h.clickOn(input);
    h.clickOn(label);
    h.key("skip", "esya@x.com", " ");
    h.key("skip", "esya@x.com", "Enter");
    expect(h.posted).toEqual([]);

    // unticking posts include; the box stays unticked across ticks until panel.json agrees
    h.change("skip", "esya@x.com", false);
    expect(skips(h)).toEqual([{ type: "setExcluded", email: "esya@x.com", excluded: false, at: expect.any(Number) }]);
    expect(h.posted).toHaveLength(1);
    h.send(state(true));
    expect(box(h, "esya")).not.toContain("checked");
    h.send(state(false));
    expect(box(h, "esya")).not.toContain("checked");
    expect(hdr(h, "esya")).toContain(">ready</span>");
    expect(row(h, "esya")).toContain('data-use="esya@x.com"');
    h.send(state(true)); // settled: the box follows the panel again
    expect(box(h, "esya")).toContain("checked");

    // a failure for that click drops the pending state (an older failure does not)
    h.change("skip", "esya@x.com", false);
    const at = skips(h)[1].at;
    h.send({ ...state(true), skipFailed: { email: "esya@x.com", at: at - 1 } });
    expect(box(h, "esya")).not.toContain("checked");
    h.send({ ...state(true), skipFailed: { email: "esya@x.com", at } });
    expect(box(h, "esya")).toContain("checked");

    // with no answer at all the box returns to the panel's value after 20 s
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(now + 1_000);
      h.change("skip", "esya@x.com", false);
      h.send(state(true));
      expect(box(h, "esya")).not.toContain("checked");
      clock.mockReturnValue(now + 1_000 + 20_001);
      h.send(state(true));
      expect(box(h, "esya")).toContain("checked");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("Usage Limits webview: Limit resets", () => {
  const now = Date.now();
  const card = (id: string, email: string, active: boolean) => ({
    id: `claude:${id}`, provider: "claude", label: `Claude · ${email}`, email, accountId: id, active, official: true, ts: now / 1000, note: null, gauges: [gauge("session", "Session (5h)", 20)],
  });
  const base = {
    type: "update", ts: now / 1000, official: true, accounts: [{ id: "m" }, { id: "s" }, { id: "n" }, { id: "t" }], eta: null, tokens: null, models: [],
    switchHtml: '<div class="swblock" data-testid="csm-switch-block"><div class="swline">claude-switch · max@x.com · auto</div></div>', switchBadges: {},
    providers: [card("m", "max@x.com", true), card("s", "soft@x.com", false), card("n", "none@x.com", false), card("t", "team@x.com", false)],
  };
  // Live 2026-11-11: a Full reset spent elsewhere comes back as resets_left 0 / usable_now false and next_grant_id moves on.
  const spent = parseCedarEmber({ cedar_ember: { eligible: true, at_limit: false, next_grant_id: "launch-2610-fable", grants: [
    { id: "full-reset-2611", type: "full", clears: ["five_hour", "seven_day", "seven_day_overage_included"], resets_left: 0, usable_now: false, use_requires_limit: false, ends_at: "2026-12-10T22:00:00Z" },
    { id: "launch-2610-fable", type: "full", gives_back_weekly: true, clears: ["five_hour", "seven_day_overage_included"], resets_left: 1, usable_now: true, use_requires_limit: false, ends_at: "2027-03-09T07:59:00Z" },
  ] } });
  const resets = (over: Record<string, unknown> = {}) => ({
    total: 6, done: null,
    accounts: [
      { id: "m", name: "max", email: "max@x.com", atLimit: true, state: "ok", kinds: [
        { kind: "fable", label: "Fable reset", count: 3, until: "9 Mar 2027", tip: "Refills your 5-hour limit and Fable allowance, and gives back what Fable used on your weekly limit", usable: true },
        { kind: "full", label: "Full reset", count: 1, until: "11 Dec", tip: "Refills your 5-hour limit, weekly limit and Fable allowance", usable: true },
        { kind: "weekly", label: "Weekly reset", count: 1, until: "11 Dec", tip: "Refills your weekly limit and Fable allowance", usable: false, why: "needs a limit hit first" },
      ] },
      { id: "s", name: "soft", email: "soft@x.com", active: false, ...accountView(spent ? { ts: now / 1000, status: spent } : undefined, undefined, now) },
      { id: "n", name: "none", email: "none@x.com", active: false, atLimit: false, state: "ok", ts: now / 1000, kinds: [] },
      { id: "t", name: "team", email: "team@x.com", active: false, atLimit: false, state: "waiting", ts: null, note: "waiting for the next usage reading · usage API rate-limited", kinds: [] },
    ],
    ...over,
  });
  const opened = { ui: { tab: "resets", expandedAccounts: {} } };
  const acct = (h: Harness, name: string) => h.root.innerHTML.split('data-testid="csm-resets-account"').find((r) => r.includes(`title="${name}@x.com"`)) ?? "";
  const resetPosts = (h: Harness) => h.posted.filter((m) => (m as { type: string }).type === "useReset") as { type: string; key: string; at: number }[];

  it("no resets field (claude-switch not installed): no Resets tab and, with no other section, no tab bar", () => {
    const h = mount();
    h.send(base);
    expect(h.root.innerHTML).not.toContain("csm-resets");
    expect(h.root.innerHTML).not.toContain("csm-limits-tabs");
  });

  it("Resets tab in the bottom bar with the total; its list shows only on that tab, under the claude-switch block; a tab click posts setUi tab", () => {
    const h = mount();
    h.send({ ...base, resets: resets() });
    let html = h.root.innerHTML;
    expect(html).toContain('<div class="ltabs" role="tablist" aria-label="Usage Limits sections" data-testid="csm-limits-tabs"><button type="button" role="tab" class="ltab active" aria-selected="true" data-tab="accounts" data-testid="csm-tab-accounts"><span class="tl">Accounts</span></button><button type="button" role="tab" class="ltab" aria-selected="false" data-tab="resets" data-testid="csm-tab-resets"><span class="tl">Resets</span><span class="tn">6</span></button></div>');
    expect(html.indexOf('data-testid="csm-account-row"')).toBeLessThan(html.indexOf("csm-limits-tabs"));
    expect(html).not.toContain("csm-resets-account");
    expect(html).not.toContain("csm-reset-row");

    h.click("tab", "resets");
    expect(h.posted).toEqual([{ type: "setUi", key: "tab", value: "resets" }]);
    html = h.root.innerHTML;
    expect(html).toContain('class="ltab active" aria-selected="true" data-tab="resets" data-testid="csm-tab-resets"><span class="tl">Resets</span><span class="tn">6</span></button>');
    expect(html.match(/data-testid="csm-resets-account"/g)).toHaveLength(4);
    expect(html.indexOf("csm-switch-block")).toBeLessThan(html.indexOf('data-testid="csm-resets"'));
    expect(html).not.toContain('data-testid="csm-account-row"');
    h.click("tab", "accounts");
    expect(h.posted).toContainEqual({ type: "setUi", key: "tab", value: "accounts" });
    expect(h.root.innerHTML).not.toContain("csm-resets-account");
  });

  it("open: per account its name, at-limit chip and note, one row per kind with Use or the reason; a spent reset has no row", () => {
    const h = mount();
    h.send({ ...base, ...opened, resets: resets() });
    const max = acct(h, "max");
    expect(max).toContain('<span class="ctitle" title="max@x.com">max</span><span class="chip">at limit</span></div>');
    expect(max).toContain('<div class="rsrow" title="Refills your 5-hour limit and Fable allowance, and gives back what Fable used on your weekly limit" data-testid="csm-reset-row"><span class="rsk">Fable reset · 3</span><span class="rsd">first expires 9 Mar 2027</span><button type="button" class="useacct" data-use-reset="m|fable" data-testid="csm-reset-use">Use</button></div>');
    expect(max).toContain('<span class="rsk">Full reset · 1</span><span class="rsd">use by 11 Dec</span><button type="button" class="useacct" data-use-reset="m|full"');
    expect(max).toContain('<span class="rsk">Weekly reset · 1</span><span class="rsd">use by 11 Dec</span><span class="rsact" title="needs a limit hit first">needs a limit hit first</span></div>');
    expect(max).not.toContain('data-use-reset="m|weekly"');

    const soft = acct(h, "soft");
    expect(soft.match(/data-testid="csm-reset-row"/g)).toHaveLength(1);
    expect(soft).toContain('<span class="rsk">Fable reset · 1</span>');
    expect(soft).toContain('data-use-reset="s|fable"');
    expect(soft).not.toContain("Full reset");
    expect(soft).not.toContain('data-use-reset="s|full"');

    expect(acct(h, "none")).toContain('<div class="rsnone">no resets</div>');
    const team = acct(h, "team");
    expect(team).toContain('<span class="rsnote" title="waiting for the next usage reading · usage API rate-limited">waiting for the next usage reading · usage API rate-limited</span>');
    expect(team).not.toContain("no resets");
    expect(h.root.innerHTML).not.toContain("csm-resets-asof"); // every reading here is fresh
    expect(h.root.innerHTML.match(/<span class="chip">at limit<\/span>/g)).toHaveLength(1);
  });

  it("Use posts useReset with its key and shows Using… until the host's done.at for that click; other Use buttons wait", () => {
    const h = mount();
    h.send({ ...base, ...opened, resets: resets() });
    h.click("useReset", "m|fable");
    const posts = resetPosts(h);
    expect(posts).toEqual([{ type: "useReset", key: "m|fable", at: expect.any(Number) }]);
    const at = posts[0].at;
    expect(acct(h, "max")).toContain('<span class="rsk">Fable reset · 3</span><span class="rsd">first expires 9 Mar 2027</span><button type="button" class="useacct" disabled aria-busy="true" data-testid="csm-reset-use">Using…</button>');
    expect(acct(h, "max")).toContain('data-use-reset="m|full" disabled data-testid="csm-reset-use">Use</button>');
    expect(acct(h, "soft")).toContain('data-use-reset="s|fable" disabled');
    h.click("useReset", "m|full");
    expect(resetPosts(h)).toHaveLength(1);

    h.send({ ...base, ...opened, resets: resets() }); // a tick while the modal is open
    expect(acct(h, "max")).toContain("Using…");
    h.send({ ...base, ...opened, resets: resets({ done: { at: at - 1 } }) }); // an older click's answer
    expect(acct(h, "max")).toContain("Using…");
    h.send({ ...base, ...opened, resets: resets({ done: { at } }) });
    expect(acct(h, "max")).not.toContain("Using…");
    expect(acct(h, "max")).toContain('data-use-reset="m|fable" data-testid="csm-reset-use">Use</button>');
    expect(acct(h, "max")).toContain('data-use-reset="m|full" data-testid="csm-reset-use">Use</button>');
  });

  it("a lost answer: Using… ends after 60 s", () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(now + 1_000);
      const h = mount();
      h.send({ ...base, ...opened, resets: resets() });
      h.click("useReset", "m|fable");
      expect(acct(h, "max")).toContain("Using…");
      clock.mockReturnValue(now + 1_000 + 59_000);
      h.send({ ...base, ...opened, resets: resets() });
      expect(acct(h, "max")).toContain("Using…");
      clock.mockReturnValue(now + 1_000 + 60_001);
      h.send({ ...base, ...opened, resets: resets() });
      expect(acct(h, "max")).not.toContain("Using…");
      expect(acct(h, "max")).toContain('data-use-reset="m|fable" data-testid="csm-reset-use">Use</button>');
    } finally {
      clock.mockRestore();
    }
  });

  it("a plain Resets tab until any reading; Claude Code CLI not found replaces the accounts; waiting for the first reading", () => {
    const loading = [{ id: "m", name: "max", email: "max@x.com", active: true, atLimit: false, state: "waiting", ts: null, note: "waiting for the next usage reading", kinds: [] }];
    const h = mount();
    h.send({ ...base, ...opened, resets: { total: null, cliMissing: true, accounts: loading, done: null } });
    expect(h.root.innerHTML).toContain('data-testid="csm-tab-resets"><span class="tl">Resets</span></button>');
    expect(h.root.innerHTML).toContain('<div class="rsnone">Claude Code CLI not found</div>');
    expect(h.root.innerHTML).not.toContain("csm-resets-account");
    const l = mount();
    l.send({ ...base, ...opened, resets: { total: null, accounts: loading, done: null } });
    expect(acct(l, "max")).toContain('<span class="rsnote" title="waiting for the next usage reading">waiting for the next usage reading</span>');
    expect(acct(l, "max")).not.toContain("no resets");
  });

  it("an old reading shows its time (active login after 10 min, others after 20 min) and a failed poll keeps the rows with its note", () => {
    const noon = new Date(2026, 10, 11, 12, 0).getTime();
    const ago = (min: number) => noon / 1000 - min * 60;
    const fable = { kind: "fable", label: "Fable reset", count: 1, until: "9 Mar 2027", tip: "T", usable: true };
    const row = (id: string, active: boolean, ts: number, note?: string) => ({
      id, name: id, email: `${id}@x.com`, active, atLimit: false, state: "ok", ts, ...(note ? { note } : {}), kinds: [fable],
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(noon);
    try {
      const h = mount();
      h.send({ ...base, ...opened, resets: { total: 6, done: null, accounts: [
        row("live", true, ago(9)), row("act", true, ago(11)), row("calm", false, ago(19)),
        row("kept", false, ago(25), "usage API rate-limited"), row("old", false, new Date(2026, 10, 10, 14, 5).getTime() / 1000),
      ] } });
      expect(acct(h, "live")).not.toContain("as of");
      expect(acct(h, "act")).toContain('<span class="rsnote" data-testid="csm-resets-asof">as of 11:49</span>');
      expect(acct(h, "calm")).not.toContain("as of");
      const kept = acct(h, "kept");
      expect(kept).toContain('<span class="ctitle" title="kept@x.com">kept</span><span class="rsnote" data-testid="csm-resets-asof">as of 11:35</span><span class="rsnote" title="usage API rate-limited">usage API rate-limited</span></div>');
      expect(kept).toContain('<span class="rsk">Fable reset · 1</span><span class="rsd">use by 9 Mar 2027</span><button type="button" class="useacct" data-use-reset="kept|fable" data-testid="csm-reset-use">Use</button>');
      expect(acct(h, "old")).toContain("as of 10 Nov 14:05");

      clock.mockReturnValue(noon + 2 * 60_000); // two minutes on, the same reading is past 10 min: the next render shows its time
      h.send({ ...base, ...opened, resets: { total: 6, done: null, accounts: [row("live", true, ago(9))] } });
      expect(acct(h, "live")).toContain("as of 11:51");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("Usage Limits webview: Burn tab", () => {
  const MIN = 60_000;
  const now = Date.now();
  const limits = (over: Record<string, unknown> = {}) => ({
    type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], burnOn: true, ui: { tab: "burn", expandedAccounts: {} },
    providers: [{ id: "claude", provider: "claude", label: "Claude", active: true, official: true, ts: now / 1000, note: null, gauges: [gauge("session", "Session (5h)", 20)] }],
    ...over,
  });
  const row = (over: Record<string, unknown> = {}) => ({
    sessionId: "s1", openId: "open-1", rank: 1, title: "Fix the login flow", meta: "52% of burn · opus-5-5 · subagents 78%",
    sharePct: 52, barPct: 100, used: "≈ 23%", rate: "+18%/h", live: true, ended: false, tip: "Fix the login flow\n52% of burn", ...over,
  });
  const burn = (over: Record<string, unknown> = {}) => ({
    type: "burn", windowMs: 15 * MIN, scaled: true,
    windows: [{ ms: 5 * MIN, label: "5m" }, { ms: 15 * MIN, label: "15m" }, { ms: 60 * MIN, label: "1h" }, { ms: 300 * MIN, label: "5h" }],
    headline: "$226/h · ≈ +118%/h of the 5h limit · full in ~24 min",
    note: "Estimate: token cost scaled by the measured 5h-limit rate.",
    rows: [row(), row({ sessionId: "s2", openId: "", rank: 2, title: "Old refactor", meta: "20% of burn · fable-5-2", sharePct: 20, barPct: 37.5, used: "≈ 9%", rate: "idle", live: false, ended: true, tip: "Old refactor" })],
    more: 3, empty: "No Claude Code usage in this window yet.", ...over,
  });
  const rowsOf = (html: string) => html.split('<div class="brow').slice(1);
  const winsOf = (html: string) => html.match(/<button type="button" class="bwin"[^>]*>[^<]*<\/button>/g) ?? [];
  const stub = (dataset: Record<string, string>, parentElement: unknown = null) => ({ dataset, classList: { contains: () => false }, parentElement });

  it("a Burn tab right after Accounts while Claude is on, Collecting usage… until the first ranking; none without it", () => {
    const h = mount();
    h.send(limits({ ui: { expandedAccounts: {} } }));
    expect(h.root.innerHTML).toContain('<button type="button" role="tab" class="ltab active" aria-selected="true" data-tab="accounts" data-testid="csm-tab-accounts"><span class="tl">Accounts</span></button><button type="button" role="tab" class="ltab" aria-selected="false" data-tab="burn" data-testid="csm-tab-burn"><span class="tl">Burn</span></button></div>');
    h.click("tab", "burn");
    expect(h.posted).toEqual([{ type: "setUi", key: "tab", value: "burn" }]);
    expect(h.root.innerHTML).toContain('<div class="bempty">Collecting usage…</div>');
    expect(h.root.innerHTML).not.toContain('data-testid="csm-account-row"');
    const off = mount();
    off.send(limits({ burnOn: false }));
    expect(off.root.innerHTML).not.toContain("csm-limits-tabs");
    expect(off.root.innerHTML).toContain('data-testid="csm-account-row"');
  });

  it("renders one two-line entry per row with rank, title, rate, used, meta and the bar, between the picker and the note", () => {
    const h = mount();
    h.send(limits());
    h.send(burn());
    const html = h.root.innerHTML;
    const [first, second] = rowsOf(html);
    expect(rowsOf(html)).toHaveLength(2);
    expect(first).toContain('title="Fix the login flow\n52% of burn"');
    expect(first).toContain('<span class="num brank">1</span>');
    expect(first).toContain('class="bdot live"');
    expect(first).toContain('<span class="btitle">Fix the login flow</span>');
    expect(first).toContain('<span class="num brate">+18%/h</span>');
    expect(first).toContain('<span class="num bused">≈ 23%</span>');
    expect(first).toContain('<span class="bmeta">52% of burn · opus-5-5 · subagents 78%</span>');
    expect(first).toContain('style="width:100%"');
    expect(second.startsWith(' ended"')).toBe(true);
    expect(second).toContain('class="bdot"');
    expect(second).toContain('style="width:37.5%"');
    expect(html).toContain('<div class="bhead">$226/h · ≈ +118%/h of the 5h limit · full in ~24 min</div>');
    expect(html).toContain('<div class="bnote">Estimate: token cost scaled by the measured 5h-limit rate.</div>');
    expect(html.indexOf('class="bwins"')).toBeLessThan(html.indexOf('class="brow'));
    expect(html.indexOf('class="bnote"')).toBeLessThan(html.indexOf("csm-limits-tabs"));
  });

  it("marks only the selected window as pressed", () => {
    const h = mount();
    h.send(limits());
    h.send(burn());
    const pressed = () => winsOf(h.root.innerHTML).filter((b) => b.includes('aria-pressed="true"'));
    expect(winsOf(h.root.innerHTML)).toHaveLength(4);
    expect(pressed()).toEqual([expect.stringContaining(">15m<")]);
    h.send(burn({ windowMs: 5 * MIN }));
    expect(pressed()).toEqual([expect.stringContaining(">5m<")]);
    expect(winsOf(h.root.innerHTML).filter((b) => b.includes('aria-pressed="false"'))).toHaveLength(3);
  });

  it("escapes payload strings in text and in attributes", () => {
    const h = mount();
    h.send(limits());
    h.send(burn({ headline: "<b>hot</b>", rows: [row({ title: "<img src=x onerror=1>", openId: 'a"b><script>', tip: '"><img src=y>', meta: "<i>m</i>" })] }));
    const html = h.root.innerHTML;
    expect(html).not.toMatch(/<img|<script|<b>|<i>/);
    expect(html).toContain("&lt;img src=x onerror=1&gt;");
    expect(html).toContain('data-open="a&quot;b&gt;&lt;script&gt;"');
    expect(html).toContain('title="&quot;&gt;&lt;img src=y&gt;"');
    expect(html).toContain("&lt;b&gt;hot&lt;/b&gt;");
  });

  it("shows the more line only when ranked sessions are hidden", () => {
    const h = mount();
    h.send(limits());
    h.send(burn());
    expect(h.root.innerHTML).toContain('<div class="bmore">+ 3 more sessions</div>');
    h.send(burn({ more: 1 }));
    expect(h.root.innerHTML).toContain('<div class="bmore">+ 1 more session</div>');
    h.send(burn({ more: 0 }));
    expect(h.root.innerHTML).not.toContain('class="bmore"');
  });

  it("shows the empty message instead of the list and keeps the picker, headline and note", () => {
    const h = mount();
    h.send(limits());
    h.send(burn({ rows: [], more: 0 }));
    const html = h.root.innerHTML;
    expect(html).toContain('<div class="bempty">No Claude Code usage in this window yet.</div>');
    expect(rowsOf(html)).toHaveLength(0);
    expect(winsOf(html)).toHaveLength(4);
    expect(html).toContain('class="bhead"');
    expect(html).toContain('class="bnote"');
  });

  it("a ranking that comes before the limits payload shows once that arrives", () => {
    const h = mount();
    h.send(burn());
    expect(h.root.innerHTML).toBe("");
    h.send(limits());
    expect(rowsOf(h.root.innerHTML)).toHaveLength(2);
  });

  it("posts burnWindow for a window button and openSession for a row (click, click inside, Enter, Space); a row without openId is inert", () => {
    const h = mount();
    h.send(limits());
    h.send(burn());
    expect(h.root.innerHTML).toContain('data-ms="300000"');
    h.click("ms", "300000");
    const [first, second] = rowsOf(h.root.innerHTML);
    expect(first).toContain('data-open="open-1" tabindex="0" role="button"');
    expect(second).not.toMatch(/data-open|tabindex|role="button"/);
    const target = stub({ open: "open-1" });
    h.clickOn(target);
    h.clickOn(stub({}, target));
    h.key("open", "open-1", "Enter");
    h.key("open", "open-1", " ");
    h.key("open", "open-1", "a");
    h.clickOn(stub({}, stub({})));
    expect(h.posted).toEqual([{ type: "burnWindow", ms: 300000 }, ...Array(4).fill({ type: "openSession", id: "open-1" })]);
  });
});

describe("Usage Limits webview: Works tab", () => {
  const now = Date.now();
  const limits = (over: Record<string, unknown> = {}) => ({
    type: "update", ts: now / 1000, official: true, accounts: [], eta: null, tokens: null, models: [], burnOn: true, ui: { tab: "works", expandedAccounts: {} },
    providers: [{ id: "claude", provider: "claude", label: "Claude", active: true, official: true, ts: now / 1000, note: null, gauges: [gauge("session", "Session (5h)", 20)] }],
    ...over,
  });
  const saas = {
    id: "saas", title: "Troupe SaaS", pct: 39, done: 21, total: 54, progress: "39% done · 61% left", meta: "2 sessions · 1 working · 3 agents",
    next: "next: E3.2 Paddle checkout", tip: "Troupe SaaS", agents: 3,
    sessions: [
      { key: "claude:1", title: "TROUPE s9 - saas", working: true, agents: 3, tip: "TROUPE s9" },
      { key: "claude:2", title: "TROUPE s36", working: false, agents: 0, tip: "TROUPE s36" },
    ],
  };
  const bali = { id: "bali", title: "Bali sources", pct: 100, done: 4, total: 4, progress: "100% done · 0% left", meta: "1 session · 0 working · 0 agents", next: "", tip: "Bali", agents: 0,
    sessions: [{ key: "claude:3", title: "ASKDALAM s1", working: false, agents: 0, tip: "ASKDALAM s1" }] };
  const works = (over: Record<string, unknown> = {}) => ({
    type: "works", on: true, note: "Progress: stories marked status: done.", empty: "No live session is working on a plan.", rows: [saas, bali], ...over,
  });
  const rowsOf = (html: string) => html.split('data-testid="csm-works-row"').slice(1);

  it("a Works tab last in the bar with its plan count once the host reports a plans folder; none without one", () => {
    const h = mount();
    h.send(limits({ ui: { expandedAccounts: {} } }));
    expect(h.root.innerHTML).not.toContain('data-tab="works"');
    h.send(works({ on: false, rows: [] }));
    expect(h.root.innerHTML).not.toContain('data-tab="works"');
    h.send(works());
    expect(h.root.innerHTML).toContain('<button type="button" role="tab" class="ltab" aria-selected="false" data-tab="works" data-testid="csm-tab-works"><span class="tl">Works</span><span class="tn">2</span></button></div>');
    h.click("tab", "works");
    expect(h.posted).toEqual([{ type: "setUi", key: "tab", value: "works" }]);
    expect(h.root.innerHTML).toContain('data-testid="csm-works"');
  });

  it("one collapsed table row per plan like an account card: chevron, title, sessions, agents and a mini done bar, then the all row", () => {
    const h = mount();
    h.send(limits());
    h.send(works());
    const html = h.root.innerHTML;
    expect(html).toContain('<div class="lhead" title="Progress: stories marked status: done."><span class="chev"></span><span class="lhn">work</span><span class="lhg"><span class="wc">ses</span><span class="wc">agt</span><span class="lhc wdone">done</span></span></div>');
    const [first, second] = rowsOf(html);
    expect(rowsOf(html)).toHaveLength(2);
    expect(first).toContain('data-wtoggle="saas" aria-expanded="false"');
    expect(first).toContain('<span class="chev">▸</span><span class="ctitle">Troupe SaaS</span>');
    expect(first).toContain('<span class="cgauges num"><span class="wc live">2</span><span class="wc on">3</span><span class="hg wdone"><span class="hgb"><b style="width:39%"></b></span>39%</span></span>');
    expect(second).toContain('<span class="wc on">1</span><span class="wc">0</span><span class="hg wdone full"><span class="hgb"><b style="width:100%"></b></span>100%</span>');
    expect(html).not.toContain('csm-works-details');
    expect(html).toContain('data-testid="csm-works-total"');
    expect(html).toContain('title="3 sessions (1 working) · 3 agents · 25 of 58 stories done"');
    expect(html).toContain('<span class="ctitle">all 2</span><span class="cgauges num"><span class="wc live">3</span><span class="wc on">3</span><span class="hg wdone"><span class="hgb"><b style="width:43%"></b></span>43%</span></span>');
  });

  it("a click or Enter on a row opens its details (stories, done and left, sessions and agents, chips, next story), again closes it; a chip opens its session", () => {
    const h = mount();
    h.send(limits());
    h.send(works());
    h.click("wtoggle", "saas");
    let html = h.root.innerHTML;
    expect(html).toContain('data-wtoggle="saas" aria-expanded="true"');
    expect(html).toContain('<span class="chev">▾</span><span class="ctitle">Troupe SaaS</span>');
    expect(html).toContain('<div class="wline num">21/54 stories · 39% done · 61% left</div><div class="wline">2 sessions · 1 working · 3 agents</div>');
    expect(html).toContain('<span class="wchip working" data-open="claude:1"');
    expect(html).toContain('<span class="wct">TROUPE s9 - saas</span><span class="wn" aria-label="3 agents">3</span>');
    expect(html).toContain('<div class="wline">next: E3.2 Paddle checkout</div>');
    expect(html.split('data-testid="csm-works-details"')).toHaveLength(2); // only the opened row
    h.click("open", "claude:2");
    expect(h.posted).toEqual([{ type: "openSession", id: "claude:2" }]);
    h.key("wtoggle", "saas", "Enter");
    html = h.root.innerHTML;
    expect(html).toContain('data-wtoggle="saas" aria-expanded="false"');
    expect(html).not.toContain('csm-works-details');
  });

  it("shows the empty hint and a 0 count while no live session works on a plan", () => {
    const h = mount();
    h.send(limits());
    h.send(works({ rows: [] }));
    expect(h.root.innerHTML).toContain('<div class="bempty">No live session is working on a plan.</div>');
    expect(h.root.innerHTML).not.toContain('csm-works-total');
    expect(h.root.innerHTML).toContain('<span class="tl">Works</span><span class="tn">0</span>');
  });
});
