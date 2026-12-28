import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMAGE_KEEP_MS, PICTURE_CHANGED, PICTURE_GONE, PICTURE_NOT_READ, PICTURE_TYPE, attachImages, imageRefs } from "../src/remoteImages";

const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");
const A = "3f0b6c2e-8a41-4d7e-9c55-0f1e2d3c4b5a";
const B = "0b5f3a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const refs = [{ id: A, sha256: sha(JPEG) }, { id: B, sha256: sha(PNG) }];

let root: string;
let dir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "csm-images-"));
  dir = path.join(root, "inbox");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const relayOf = (files: Record<string, Buffer>) => async (id: string) => files[id];

describe("attachImages", () => {
  it("writes each picture privately under its id and ends the message with the paths", async () => {
    const r = await attachImages("buna bak", refs, relayOf({ [A]: JPEG, [B]: PNG }), dir);
    const files = [path.join(dir, `${A}.jpg`), path.join(dir, `${B}.png`)];
    expect(r).toEqual({ ok: true, text: `buna bak [Pictures from the phone, open with Read: ${files[0]} , ${files[1]}]` });
    expect(files.map((f) => fs.readFileSync(f))).toEqual([JPEG, PNG]);
    expect(files.map((f) => fs.statSync(f).mode & 0o777)).toEqual([0o600, 0o600]);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it.each([
    ["gone from the relay", { [A]: JPEG }, PICTURE_GONE],
    ["changed on the way", { [A]: JPEG, [B]: Buffer.concat([PNG, Buffer.from([1])]) }, PICTURE_CHANGED],
  ])("one picture %s stops the message, and nothing is written", async (_what, files, reason) => {
    expect(await attachImages("x", refs, relayOf(files), dir)).toEqual({ ok: false, reason });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses a file that is no JPEG or PNG even when its hash is the signed one, and a failed fetch", async () => {
    const script = Buffer.from("#!/bin/sh\n");
    expect(await attachImages("x", [{ id: A, sha256: sha(script) }], relayOf({ [A]: script }), dir)).toEqual({ ok: false, reason: PICTURE_TYPE });
    const failed = await attachImages("x", refs, async () => Promise.reject(new Error("HTTP 500")), dir);
    expect(failed).toEqual({ ok: false, reason: `${PICTURE_NOT_READ} (HTTP 500)` });
  });

  it("drops pictures older than 7 days when a new one arrives", async () => {
    fs.mkdirSync(dir);
    const now = Date.now();
    for (const [name, age] of [["old.jpg", IMAGE_KEEP_MS + 60_000], ["recent.jpg", IMAGE_KEEP_MS - 60_000]] as const) {
      fs.writeFileSync(path.join(dir, name), JPEG);
      fs.utimesSync(path.join(dir, name), new Date(now - age), new Date(now - age));
    }
    await attachImages("x", [refs[0]], relayOf({ [A]: JPEG }), dir, now);
    expect(fs.readdirSync(dir).sort()).toEqual([`${A}.jpg`, "recent.jpg"]);
  });
});

describe("imageRefs", () => {
  it("takes 1 to 4 references and nothing that could name another file", () => {
    expect(imageRefs(refs)).toEqual(refs);
    const [ref] = refs;
    for (const bad of [undefined, null, {}, [], Array(5).fill(ref), [null], [{ ...ref, id: "../../x" }], [{ ...ref, id: `${A}/..` }], [{ ...ref, sha256: "ab" }], [{ id: A }]]) {
      expect(imageRefs(bad)).toBeUndefined();
    }
  });
});
