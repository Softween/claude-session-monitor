import { describe, expect, it } from "vitest";
import { projectOf, readProjectRules, tabOwner } from "../src/projects";

const rules = readProjectRules([
  { name: "askdalam", patterns: ["askdalam", "dalam"] },
  { name: "getfund", patterns: ["getfund", "glossgo-fund"] },
  { name: "glossgo", patterns: ["glossgo"] },
]);

describe("readProjectRules", () => {
  it("drops malformed, duplicate and reserved entries and lowercases patterns", () => {
    expect(readProjectRules([{ name: "A", patterns: ["Foo", 3, " "] }, { name: "A", patterns: ["x"] }, { name: "other", patterns: ["y"] }, { patterns: ["z"] }, "x"])).toEqual([
      { name: "A", patterns: ["foo"] },
    ]);
    expect(readProjectRules(undefined)).toEqual([]);
  });
});

describe("projectOf", () => {
  it("is undefined without rules", () => {
    expect(projectOf([], { cwd: "/r/glossgo/glossgo-be" })).toBeUndefined();
  });

  it("takes the cwd first, the more specific rule winning", () => {
    expect(projectOf(rules, { cwd: "/r/glossgo/glossgo-fund", title: "glossgo bug" })).toBe("getfund");
    expect(projectOf(rules, { cwd: "/r/external/askdalam", title: "getfund deck" })).toBe("askdalam");
  });

  it("uses a title that names one project when the cwd names none", () => {
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Getfund için rakip siteler", refs: ["cd glossgo/glossgo-be"] })).toBe("getfund");
  });

  it("does not count getfund's glossgo-fund as glossgo in a title", () => {
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "glossgo-fund deploy" })).toBe("getfund");
  });

  it("settles a title naming two projects by tool-call paths", () => {
    const refs = ["/r/glossgo/glossgo-fund/a.ts", "/r/glossgo/glossgo-fund/b.ts", "cd /r/glossgo/glossgo-be"];
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Glossgo ve getfund", refs })).toBe("getfund");
  });

  it("falls back to the most hit project in tool calls, a tie to the newest", () => {
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Bus sorunu", refs: ["/r/external/askdalam/x", "/r/glossgo/glossgo-fe/y"] })).toBe("glossgo");
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Bus sorunu", refs: ["/r/glossgo/glossgo-fe/y", "/r/external/askdalam/x"] })).toBe("askdalam");
  });

  it("then the last prompt, then nothing", () => {
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Sorun çözümü", prompt: "dalam admin paneli" })).toBe("askdalam");
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "Farsight villa listings page" })).toBeUndefined();
  });

  it("takes the project a tab name states over the cwd and the tool calls, configured or not", () => {
    const refs = ["/r/external/askdalam/x"];
    expect(projectOf(rules, { cwd: "/r/REPOS", title: "WEBSHOP s5 - E10.13 readers", refs })).toBe("webshop");
    expect(projectOf(rules, { cwd: "/r/external/askdalam", title: "GETFUND s2 - launch" })).toBe("getfund");
    expect(projectOf(rules, { title: "MAKİNE s1 - queue" })).toBe("makine");
    expect(projectOf(rules, { title: "CLAUDE ARAÇLARI s1 - panel" })).toBe("claude araçları"); // "I" of a Turkish word is "ı"
    expect(projectOf(rules, { title: "INSTAGRAM s1 - reel" })).toBe("instagram");
    expect(projectOf([], { title: "WEBSHOP s5 - readers" })).toBeUndefined();
  });
});

describe("tabOwner", () => {
  it("is the project and place of a tab name, and nothing for other titles", () => {
    expect(tabOwner("WEBSHOP s12 - checkout")).toBe("WEBSHOP s12");
    expect(tabOwner("DALAM PARTNER s1 - listings")).toBe("DALAM PARTNER s1");
    for (const title of ["Fix the s3 - upload bug", "WEBSHOP - checkout", "s1 - x", "", undefined]) expect(tabOwner(title)).toBe("");
  });
});
