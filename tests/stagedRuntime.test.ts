import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Build } from "../src/loadRuntime";
import { markBad, stageRuntime, stagedRuntimes } from "../src/stagedRuntime";

const NOW = Date.UTC(2026, 11, 28, 12);
const CODE = Buffer.from("exports.activate = () => {};");

describe("staged runtime", () => {
  let dir: string;
  const stage = (code = CODE, at = NOW) => stageRuntime(dir, code, "2.65.0", at);
  const taken = (found: Build | string): Build => {
    expect(found).toBeTypeOf("object");
    return found as Build;
  };
  const rewrite = (change: Record<string, unknown>): void => {
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
  };
  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "csm-staged-")), "runtime");
  });
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  it("reads what was staged, as the same build until it is staged again", () => {
    const { sha256, version } = stage();
    expect(version).toBe(`2.65.0+${sha256.slice(0, 8)}`);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const read = stagedRuntimes(0);
    const build = taken(read(dir));
    expect(build).toEqual({ id: sha256, version, file: path.join(dir, `runtime-${sha256}.js`), source: CODE.toString() });
    expect(read(dir)).toBe(build);
    stage(CODE, NOW + 1);
    expect(taken(read(dir))).toEqual(build);
    expect(read(dir)).not.toBe(build);
  });

  it("keeps only the last build in the folder", () => {
    stage();
    markBad(taken(stagedRuntimes(0)(dir)), "why");
    fs.writeFileSync(path.join(dir, "notes.txt"), "mine");
    const { sha256 } = stage(Buffer.from("other"));
    expect(fs.readdirSync(dir).sort()).toEqual(["manifest.json", "notes.txt", `runtime-${sha256}.js`]);
  });

  it("takes no build that failed in some window, until it is staged again", () => {
    const { version } = stage();
    const read = stagedRuntimes(0);
    markBad(taken(read(dir)), "failed: limits");
    expect(read(dir)).toBe(`staged ${version} failed before; stage it again to retry`);
    stage(CODE, NOW + 1);
    taken(read(dir));
  });

  it("takes no build from before the installed version", () => {
    const { version } = stage();
    expect(stagedRuntimes(NOW)(dir)).toBe(`staged ${version} is older than the installed version`);
    taken(stagedRuntimes(NOW - 1)(dir));
  });

  it("takes nothing others can write to", () => {
    const { sha256 } = stage();
    for (const [name, mode] of [["", 0o770], ["manifest.json", 0o666], [`runtime-${sha256}.js`, 0o620]] as const) {
      const file = path.join(dir, name);
      const { mode: before } = fs.statSync(file);
      fs.chmodSync(file, mode);
      expect(stagedRuntimes(0)(dir), name).toContain("others can write to it");
      fs.chmodSync(file, before);
    }
    taken(stagedRuntimes(0)(dir));
  });

  it.runIf(process.platform === "darwin")("staging leaves no ACL that lets others write past the mode", () => {
    fs.mkdirSync(dir);
    execFileSync("/bin/chmod", ["+a", "everyone allow write,append,delete,add_file,delete_child,file_inherit,directory_inherit", dir]);
    const { sha256 } = stage();
    const listed = execFileSync("/bin/ls", ["-lde", dir, path.join(dir, "manifest.json"), path.join(dir, `runtime-${sha256}.js`)], { encoding: "utf8" });
    expect(listed).not.toContain("allow");
  });

  it("takes nothing where the system cannot say whose files they are", () => {
    stage();
    vi.stubGlobal("process", { ...process, getuid: undefined });
    try {
      expect(stagedRuntimes(0)(dir)).toContain("cannot be told who may write");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("takes nothing that is not what the manifest names, or a link", () => {
    const { sha256 } = stage();
    const file = path.join(dir, `runtime-${sha256}.js`);
    fs.writeFileSync(file, "changed");
    expect(stagedRuntimes(0)(dir)).toContain("is not the build the manifest names");
    fs.rmSync(file);
    fs.writeFileSync(path.join(dir, "elsewhere.js"), CODE);
    fs.symlinkSync(path.join(dir, "elsewhere.js"), file);
    expect(stagedRuntimes(0)(dir)).toContain("ELOOP");
  });

  it.each([
    [{ apiVersion: 99 }, "it is made for loader API 99, this loader has 2"],
    [{ sha256: "../../x" }, "no SHA-256"],
    [{ version: "2.65.0\nx" }, "no version"],
    [{ stagedAt: "soon" }, "no date"],
  ])("refuses the manifest %j", (change, why) => {
    stage();
    rewrite(change);
    expect(stagedRuntimes(0)(dir)).toContain(why);
  });

  it("says what is wrong with the folder", () => {
    expect(stagedRuntimes(0)("relative/folder")).toContain("not an absolute path");
    expect(stagedRuntimes(0)(dir)).toContain("ENOENT");
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "manifest.json"), "{", { mode: 0o600 });
    expect(stagedRuntimes(0)(dir)).toContain("nothing taken from the staging folder");
  });
});
