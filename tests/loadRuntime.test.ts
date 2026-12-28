import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const v8Flags = vi.hoisted(() => ({ set: [] as string[] }));
vi.mock("v8", () => ({ setFlagsFromString: (flag: string) => void v8Flags.set.push(flag) }));

import { buildOf, loadRuntime, type Build } from "../src/loadRuntime";

const API = Symbol.for("claudeSessionMonitor.vscode");
const SHIM = path.resolve(__dirname, "../src/vscodeShim.cjs");
const api = { flags: v8Flags.set } as unknown as typeof import("vscode");

describe("loadRuntime", () => {
  let dir: string;
  const bundle = (code: string): Build => buildOf(path.join(dir, "runtime.js"), Buffer.from(code), "1.0.0");
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-load-"));
    v8Flags.set.length = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("gives the bundle's `vscode` the loader's API object, only while the bundle loads", () => {
    const runtime = loadRuntime(bundle(`exports.activate = () => {}; exports.vscode = require(${JSON.stringify(SHIM)});`), api) as unknown as Record<string, unknown>;
    expect(runtime.vscode).toBe(api);
    expect(typeof runtime.activate).toBe("function");
    expect(API in globalThis).toBe(false);
  });

  it("loads it with V8's compilation cache off", () => {
    const runtime = loadRuntime(bundle(`exports.flags = [...require(${JSON.stringify(SHIM)}).flags];`), api) as unknown as Record<string, unknown>;
    expect(runtime.flags).toEqual(["--no-compilation-cache"]); // while it loaded
    expect(v8Flags.set).toEqual(["--no-compilation-cache", "--compilation-cache"]);
  });

  it("puts the cache and the global back when the bundle throws", () => {
    expect(() => loadRuntime(bundle(`throw new Error("broken build");`), api)).toThrow("broken build");
    expect(v8Flags.set).toEqual(["--no-compilation-cache", "--compilation-cache"]);
    expect(API in globalThis).toBe(false);
  });

  it("runs the text it was given, not the file, and gives it the file's name and a require of its own", () => {
    const build = bundle(`exports.at = __filename; exports.os = require("os"); exports.stack = new Error("here").stack;`);
    fs.writeFileSync(build.file, `throw new Error("the file was read again");`);
    const runtime = loadRuntime(build, api) as unknown as Record<string, any>;
    expect(runtime.at).toBe(build.file);
    expect(runtime.os.EOL).toBe(os.EOL);
    expect(runtime.stack).toContain(`${build.file}:1:`);
  });

  it("names a build by the SHA-256 of its bytes", () => {
    expect(buildOf("f", Buffer.from("abc"), "1").id).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
