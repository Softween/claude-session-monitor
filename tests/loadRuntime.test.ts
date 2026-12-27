import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const v8Flags = vi.hoisted(() => ({ set: [] as string[] }));
vi.mock("v8", () => ({ setFlagsFromString: (flag: string) => void v8Flags.set.push(flag) }));

import { loadRuntime } from "../src/loadRuntime";

const API = Symbol.for("claudeSessionMonitor.vscode");
const SHIM = path.resolve(__dirname, "../src/vscodeShim.cjs");
const api = { flags: v8Flags.set } as unknown as typeof import("vscode");

describe("loadRuntime", () => {
  let dir: string;
  const bundle = (code: string): string => {
    const file = path.join(dir, "runtime.js");
    fs.writeFileSync(file, code);
    return file;
  };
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
});
