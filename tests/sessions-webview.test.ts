// Runs the real Sessions webview script (an inline <script> in a TS template string, which tsc does not see) against a stub DOM.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

function mount() {
  const src = readFileSync(join(__dirname, "..", "src", "webview", "sessionsHtml.ts"), "utf8");
  const open = src.indexOf("<script", src.indexOf("Loading Claude and Codex sessions"));
  const script = src.slice(src.indexOf(">", open) + 1, src.indexOf("</script>", open));
  const handlers: Record<string, (ev: unknown) => void> = {};
  const posted: unknown[] = [];
  const root = { innerHTML: "", addEventListener: (t: string, fn: (ev: unknown) => void) => { handlers[t] = fn; } };
  let onMessage: (e: { data: unknown }) => void = () => undefined;
  vm.runInNewContext(script, {
    document: { getElementById: () => root, querySelectorAll: () => [] },
    window: { addEventListener: (_t: string, fn: typeof onMessage) => { onMessage = fn; } },
    acquireVsCodeApi: () => ({ postMessage: (m: unknown) => { posted.push(m); }, getState: () => ({}), setState: () => undefined }),
    setInterval: () => 0,
  });
  return {
    root, posted, send: (data: unknown) => onMessage({ data }),
    click: (cls: string, dataset: object) => handlers.click({ target: { dataset, classList: { contains: (c: string) => c === cls } }, currentTarget: root }),
  };
}
const row = (over: object = {}) => ({
  id: "claude:a1", provider: "claude", providerLabel: "Claude", title: "WEBSHOP s1 - checkout <b>", who: "WEBSHOP s1", machine: "rack", tabOn: "", worksOn: "", account: "ann", sub: "", reset: "", tokens: "", share: 0,
  hog: false, model: "Opus 5.6", effort: "", lastMs: 0, dir: "shop", project: "webshop", projectIdx: 0, cpu: null, rssMb: null, cpuHog: false, stale: false,
  closing: "", closingText: "", due: "", late: "", watch: "", ended: false, canTranscript: false, canKill: false, canResume: false, closeOn: "", tip: "", ...over,
});
const payload = (rows: object[], over: object = {}) => ({
  type: "update", groups: [{ key: "working", label: "Working", count: rows.length, rows }], totalCpu: 12, totalRss: null, effort: "", filter: "",
  providerCounts: { all: 2, claude: 2, codex: 0 }, providerFilter: "all", projects: { names: ["webshop"], counts: { webshop: 2 }, filter: "all" },
  machines: { names: ["rack", "desk"], counts: { rack: 1, desk: 1 }, filter: "all" }, machineNote: "", accounts: true, health: [{ provider: "claude", state: "ready" }], emptyMessage: "", ...over,
});

describe("Sessions webview", () => {
  it("shows who works on what on which computer, this window's Mac in orange", () => {
    const h = mount();
    h.send(payload([row(), row({ id: "claude:b2", machine: "desk" })]));
    const html = h.root.innerHTML;
    expect(html).toContain('>WEBSHOP s1</span> - checkout &lt;b&gt;'); // the name in the project color, then the topic, escaped
    expect(html).toContain('<span class="mac own" data-testid="csm-row-machine">rack</span>');
    expect(html).toContain('<span class="mac" data-testid="csm-row-machine">desk</span>');
    expect(html).toContain('data-testid="csm-row-account">ann</span>');
    expect(html).toContain('data-machine="all" aria-pressed="true">All Macs 2<');
    expect(html).toContain("rack CPU 12%");
    expect(html).not.toContain(">webshop</span>"); // the name says it already
  });

  it("says on which computer the tab is when it is not on the one the session runs on", () => {
    const h = mount();
    h.send(payload([row({ tabOn: "desk <b>" })]));
    expect(h.root.innerHTML).toContain('data-testid="csm-row-machine">rack<span class="tabon" data-testid="csm-row-tab"> · tab on desk &lt;b&gt;</span></span>');
    h.send(payload([row({ tabOn: "" })]));
    expect(h.root.innerHTML).not.toContain("csm-row-tab");
  });

  it("says on which other computers a command of it works", () => {
    const h = mount();
    h.send(payload([row({ worksOn: "desk, <b>", tabOn: "desk" })]));
    expect(h.root.innerHTML).toContain('data-testid="csm-row-machine">rack<span class="works" data-testid="csm-row-works"> → desk, &lt;b&gt;</span><span class="tabon"');
    h.send(payload([row()]));
    expect(h.root.innerHTML).not.toContain("csm-row-works");
  });

  it("has a button that closes a session of another Mac, an ended one only leaves the list", () => {
    const h = mount();
    h.send(payload([row({ machine: "desk", closeOn: "desk <b>", canResume: true })]));
    expect(h.root.innerHTML).toContain('data-act="closeAway" data-testid="csm-row-close" title="Close on desk &lt;b&gt;: ends the session and its tab" aria-label="Close on desk &lt;b&gt;: ends the session and its tab">✕</button>');
    expect(h.root.innerHTML).not.toContain('data-act="resume"');
    h.send(payload([row(), row({ ended: true })]));
    expect(h.root.innerHTML).not.toContain("csm-row-close");
  });

  it("filters by computer", () => {
    const h = mount();
    h.send(payload([row()]));
    h.click("pfilter", { machine: "desk" });
    h.click("pfilter", { project: "webshop" });
    h.click("pfilter", { provider: "claude" });
    expect(h.posted).toEqual([{ type: "filterMachine", id: "desk" }, { type: "filterProject", id: "webshop" }, { type: "filterProvider", id: "claude" }]);
  });

  it("looks as before with one computer and one account: no strip, no badge", () => {
    const h = mount();
    h.send(payload([row({ machine: "", who: "", title: "Checkout" })], { machines: null, accounts: false }));
    expect(h.root.innerHTML).not.toContain("csm-machine-filter");
    expect(h.root.innerHTML).not.toContain("csm-row-machine");
    expect(h.root.innerHTML).not.toContain("csm-row-account");
    expect(h.root.innerHTML).toContain(">webshop</span>");
    expect(h.root.innerHTML).toContain(">CPU 12%");
  });

  it("says why the other Mac's sessions are missing", () => {
    const h = mount();
    h.send(payload([], { groups: [], machineNote: "desk: no data since 21:40, macpair has no connection" }));
    expect(h.root.innerHTML).toContain("desk: no data since 21:40");
  });
});
