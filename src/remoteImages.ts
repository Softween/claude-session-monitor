/**
 * remoteImages.ts - the pictures of a remote `send`. The signed arguments name
 * each one by the relay's upload id and the SHA-256 the phone computed; the
 * window that took the command fetches them (`GET <url>/fleet/uploads/<id>`),
 * checks the hash and the first bytes, writes them to
 * ~/.claude/state/fleet-inbox/<id>.jpg|png (0600 in a 0700 folder, dropped after
 * 7 days) and ends the message with their paths, which Claude opens with Read.
 * Only then does the command run or go to another window, so a window of an older
 * version delivers the finished text. No vscode import.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { writePrivateTextAtomic } from "./kernel/privateFiles";

export const IMAGES_DIR = path.join(os.homedir(), ".claude", "state", "fleet-inbox");
export const MAX_IMAGES = 4;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_KEEP_MS = 7 * 24 * 3600_000;

export const PICTURE_CHANGED = "a picture does not match the signed one; nothing was delivered";
export const PICTURE_TYPE = "a picture is not a JPEG or PNG; nothing was delivered";
export const PICTURE_GONE = "a picture is no longer on the relay; nothing was delivered";
export const PICTURE_NOT_READ = "a picture could not be fetched from the relay; nothing was delivered";

export interface ImageRef { id: string; sha256: string }

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/; // the file name comes from it, so nothing else passes
const SHA256 = /^[0-9a-f]{64}$/;

/** The signed `images` argument: 1 to 4 `{id, sha256}`, else undefined. */
export function imageRefs(raw: unknown): ImageRef[] | undefined {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_IMAGES) return undefined;
  const refs = raw.map((r: Partial<ImageRef> | null) => ({ id: r?.id, sha256: r?.sha256 }));
  return refs.every((r): r is ImageRef => typeof r.id === "string" && UUID.test(r.id) && typeof r.sha256 === "string" && SHA256.test(r.sha256))
    ? refs
    : undefined;
}

/** The file extension its first bytes stand for, or undefined for anything but a JPEG or PNG. */
function extensionOf(bytes: Buffer): "jpg" | "png" | undefined {
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "jpg";
  return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "png" : undefined;
}

/** Removes the pictures older than 7 days; a file that cannot be read or removed stays. */
function dropOld(dir: string, now: number): void {
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > IMAGE_KEEP_MS) fs.unlinkSync(file);
    } catch {
      /* another window removed it */
    }
  }
}

/**
 * `text` with the paths of its fetched pictures at the end, or why the message
 * must not go out: one picture that is missing, changed or of another type stops
 * the whole message. `fetchImage` answers undefined for a picture the relay no
 * longer has.
 */
export async function attachImages(
  text: string,
  refs: ImageRef[],
  fetchImage: (id: string) => Promise<Buffer | undefined>,
  dir = IMAGES_DIR,
  now = Date.now(),
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let bodies: Array<Buffer | undefined>;
  try {
    bodies = await Promise.all(refs.map((r) => fetchImage(r.id)));
  } catch (e) {
    return { ok: false, reason: `${PICTURE_NOT_READ} (${e instanceof Error ? e.message : String(e)})` };
  }
  const files: Array<{ file: string; bytes: Buffer }> = [];
  for (const [i, { id, sha256 }] of refs.entries()) {
    const bytes = bodies[i];
    if (!bytes) return { ok: false, reason: PICTURE_GONE };
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) return { ok: false, reason: PICTURE_CHANGED };
    const ext = extensionOf(bytes);
    if (!ext) return { ok: false, reason: PICTURE_TYPE };
    files.push({ file: path.join(dir, `${id}.${ext}`), bytes });
  }
  dropOld(dir, now);
  for (const { file, bytes } of files) writePrivateTextAtomic(file, bytes);
  return { ok: true, text: `${text} [Pictures from the phone, open with Read: ${files.map((f) => f.file).join(" , ")}]` };
}
