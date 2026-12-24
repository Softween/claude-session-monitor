import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { machineHost, readPinnedHost } from "../src/machineHost";

describe("machineHost", () => {
  it("never reports a remote window under the name of the computer it is shown on", () => {
    expect(machineHost(undefined, "ssh-remote", "Mac.home", "worker.local")).toBe("worker.local");
    expect(machineHost("m2max", "ssh-remote", "Mac.home", "worker.local")).toBe("m2max");
  });

  it("takes the pinned name, then the setting, then the OS name in a local window", () => {
    expect(machineHost("pinned", undefined, "Mac.home", "os.local")).toBe("pinned");
    expect(machineHost(undefined, undefined, "Mac.home", "os.local")).toBe("Mac.home");
    expect(machineHost(undefined, undefined, "", "os.local")).toBe("os.local");
    expect(machineHost(undefined, undefined, "x".repeat(80), "os.local")).toHaveLength(64);
  });
});

describe("readPinnedHost", () => {
  it("reads the first line and ignores a missing file or an invalid name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-host-"));
    const file = path.join(dir, "host");
    try {
      expect(readPinnedHost(file)).toBeUndefined();
      fs.writeFileSync(file, " m2max \nsecond line\n");
      expect(readPinnedHost(file)).toBe("m2max");
      for (const bad of ["", "two words", "a/b", "x".repeat(65)]) {
        fs.writeFileSync(file, bad);
        expect(readPinnedHost(file)).toBeUndefined();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
