import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseTranscriptTail } from "../src/core";
import { AGENT_QUIET_MS, parsePlan, planNames, planOf, WorksReader, type WorkSessionInput } from "../src/works";

const PLAN = `---
plan-id: demo-plan
repo: Org/demo
title: Demo Plan v1 # comment
---

## E1 - Foundation

### E1.1 - Ledger table
model: opus
status: done
evidence: #42

Body.

### E1.2 - Payout job
status: dropped

### E1.3 - Payout API
status: in-progress

\`\`\`
### E9.9 - Not a story
status: done
\`\`\`

### E2.1 - Admin screen
model: opus

status: done
`;

describe("parsePlan", () => {
  it("counts done stories over the ones that count, skips fenced code and takes the frontmatter title", () => {
    expect(parsePlan(PLAN, "demo-plan")).toEqual({ title: "Demo Plan v1", done: 2, total: 3, next: { id: "E1.3", title: "Payout API" } });
  });

  it("blank lines between the heading and its metadata are skipped (plan-sync), a body line ends it; no frontmatter falls back to the folder name", () => {
    expect(parsePlan("### E1.1 - A\n\nstatus: done\n", "folder")).toEqual({ title: "folder", done: 1, total: 1 });
    expect(parsePlan("### E1.1 - A\nBody.\nstatus: done\n", "folder")).toEqual({ title: "folder", done: 0, total: 1, next: { id: "E1.1", title: "A" } });
  });

  it("every story done leaves no next story", () => {
    expect(parsePlan("### E1.1 - A\nstatus: Done\n", "f")).toEqual({ title: "f", done: 1, total: 1 });
  });
});

describe("planNames", () => {
  it("reads plan folders from paths, commands, prompts and patterns, once each", () => {
    expect(planNames({ file_path: "/r/docs/workspace/plans/troupe-saas/STATE.md" })).toEqual(["troupe-saas"]);
    expect(planNames({ command: "sed -n 1,9p docs/workspace/plans/a/x.md docs/workspace/plans/a/y.md docs/workspace/plans/b/z.md" })).toEqual(["a", "b"]);
    expect(planNames({ prompt: "Story E1.2 of docs/workspace/plans/perch/epics-and-stories.md" })).toEqual(["perch"]);
  });

  it("names nothing for globs, other keys or a survey of more than three plans", () => {
    expect(planNames({ command: "ls docs/workspace/plans/*/STATE.md" })).toEqual([]);
    expect(planNames({ content: "docs/workspace/plans/a/" })).toEqual([]);
    expect(planNames({ command: ["a", "b", "c", "d"].map((p) => `docs/workspace/plans/${p}/STATE.md`).join(" ") })).toEqual([]);
    expect(planNames(null)).toEqual([]);
  });
});

describe("planOf", () => {
  const known = (n: string) => n !== "gone";
  it("takes the known plan named most often, a tie going to the most recent", () => {
    expect(planOf(["a", "b", "a", "gone", "gone", "gone"], known)).toBe("a");
    expect(planOf(["a", "b"], known)).toBe("b");
    expect(planOf(["gone"], known)).toBeUndefined();
    expect(planOf(undefined, known)).toBeUndefined();
  });
});

describe("WorksReader", () => {
  let root: string;
  let projects: string;
  const NOW = Date.parse("2026-12-20T01:00:00Z");

  const plan = (name: string, text: string) => {
    fs.mkdirSync(path.join(root, "docs/workspace/plans", name), { recursive: true });
    fs.writeFileSync(path.join(root, "docs/workspace/plans", name, "epics-and-stories.md"), text);
  };
  /** A transcript with subagents: each [finished, minutes since its log changed]. */
  const transcript = (id: string, agents: [boolean, number][]) => {
    const file = path.join(projects, `${id}.jsonl`);
    fs.writeFileSync(file, "");
    const dir = path.join(projects, id, "subagents");
    fs.mkdirSync(dir, { recursive: true });
    agents.forEach(([finished, minutes], i) => {
      fs.writeFileSync(path.join(dir, `agent-${i}.meta.json`), JSON.stringify({ agentType: "implementer", ...(finished ? { finished: true } : {}) }));
      const log = path.join(dir, `agent-${i}.jsonl`);
      fs.writeFileSync(log, "{}\n");
      const t = (NOW - minutes * 60_000) / 1000;
      fs.utimesSync(log, t, t);
    });
    return file;
  };
  const session = (over: Partial<WorkSessionInput>): WorkSessionInput => ({ key: "claude:x", title: "x", live: true, working: true, cwd: path.join(root, "glossgo"), ...over });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "csm-works-"));
    projects = path.join(root, "projects");
    fs.mkdirSync(path.join(root, "glossgo"), { recursive: true });
    fs.mkdirSync(projects);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("is off without a plans folder above any workspace or session folder", () => {
    const out = new WorksReader().build([session({ cwd: projects })], [projects], NOW);
    expect(out.on).toBe(false);
    expect(out.rows).toEqual([]);
  });

  it("groups live sessions by plan, counts running agents and sorts the busiest plan first", () => {
    plan("saas", "---\ntitle: SaaS\n---\n### E1.1 - A\nstatus: done\n### E1.2 - B\n### E1.3 - C\n### E1.4 - D\nstatus: done\n");
    plan("bali", "### E1.1 - Crawl\nstatus: done\n### E1.2 - Graph\n");
    const lead = transcript("lead", [[false, 2], [false, AGENT_QUIET_MS / 60_000 + 1], [true, 1], [false, 5]]);
    const out = new WorksReader().build(
      [
        session({ key: "claude:1", title: "TROUPE s9", transcriptPath: lead, planRefs: ["saas", "saas"] }),
        session({ key: "claude:2", title: "TROUPE s36", working: false, planRefs: ["bali", "saas"] }),
        session({ key: "claude:3", title: "ASKDALAM s1", planRefs: ["bali"] }),
        session({ key: "claude:4", title: "ended one", live: false, planRefs: ["bali"] }),
        session({ key: "claude:5", title: "no plan", planRefs: ["missing"] }),
      ],
      [],
      NOW,
    );
    expect(out.on).toBe(true);
    expect(out.headline).toBe("2 works · 3 sessions · 2 agents");
    expect(out.rows.map((r) => [r.id, r.title, r.count, r.pct, r.progress, r.meta, r.next])).toEqual([
      ["saas", "SaaS", "2/4", 50, "50% done · 50% left", "2 sessions · 1 working · 2 agents", "next: E1.2 B"],
      ["bali", "bali", "1/2", 50, "50% done · 50% left", "1 session · 1 working · 0 agents", "next: E1.2 Graph"],
    ]);
    expect(out.rows[0].sessions.map((s) => [s.key, s.title, s.working, s.agents])).toEqual([
      ["claude:1", "TROUPE s9", true, 2],
      ["claude:2", "TROUPE s36", false, 0],
    ]);
  });

  it("an empty list with the hint while no live session names a plan", () => {
    plan("saas", "### E1.1 - A\n");
    const out = new WorksReader().build([session({ planRefs: [] })], [root], NOW);
    expect(out).toMatchObject({ on: true, headline: "", rows: [] });
    expect(out.empty).toContain("docs/workspace/plans/<plan>/");
  });

  it("re-reads a plan file after it changes", () => {
    plan("saas", "### E1.1 - A\n");
    const reader = new WorksReader();
    const s = [session({ planRefs: ["saas"] })];
    expect(reader.build(s, [], NOW).rows[0].count).toBe("0/1");
    plan("saas", "### E1.1 - A\nstatus: done\n### E1.2 - B\n");
    expect(reader.build(s, [], NOW).rows[0].count).toBe("1/2");
  });
});

describe("parseTranscriptTail planRefs", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-planrefs-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps the plan names of tool calls, also across appended lines", () => {
    const file = path.join(dir, "s.jsonl");
    const use = (input: unknown) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Read", input }] }, timestamp: "2026-12-20T00:00:00Z" }) + "\n";
    fs.writeFileSync(file, use({ file_path: "/r/docs/workspace/plans/saas/STATE.md" }) + use({ command: "git status" }));
    const first = parseTranscriptTail(file);
    expect(first.planRefs).toEqual(["saas"]);
    fs.appendFileSync(file, use({ prompt: "Do E1.2 of docs/workspace/plans/bali/epics-and-stories.md" }));
    expect(parseTranscriptTail(file, first).planRefs).toEqual(["saas", "bali"]);
  });
});
