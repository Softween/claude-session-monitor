/**
 * remoteImages.ts - the pictures of a remote `send`. The signed arguments name
 * each one by the relay's upload id and the SHA-256 the phone computed; the
 * window that took the command fetches them (`GET <url>/fleet/uploads/<id>`),
 * checks the hash and the first bytes, writes them to
 * ~/.claude/state/fleet-inbox/<start of the hash>.jpg|png (0600 in a 0700 folder;
 * the next picture drops those older than 7 days) and ends the message with their
 * paths, which Claude opens with Read. The name comes from the signed hash, not
 * from the id the relay chose: two pictures under one id stay two files.
 * Only then does the command run or go to another window, so a window of an older
 * version delivers the finished text. No vscode import.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { writePrivateTextAtomic } from "./kernel/privateFiles";
import { REMOTE_LINE_MAX } from "./remoteInput";

export const IMAGES_DIR = path.join(os.homedir(), ".claude", "state", "fleet-inbox");
export const MAX_IMAGES = 4;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_KEEP_MS = 7 * 24 * 3600_000;

export const PICTURE_CHANGED = "a picture does not match the signed one; nothing was delivered";
export const PICTURE_TYPE = "a picture is not a JPEG or PNG; nothing was delivered";
export const PICTURE_GONE = "a picture is no longer on the relay; nothing was delivered";
export const PICTURE_NOT_SAVED = "a picture could not be saved on this Mac; nothing was delivered";
export const TEXT_TOO_LONG = "the message is too long to carry pictures; nothing was delivered";
export const PICTURE_NOT_READ = "a picture could not be fetched from the relay; nothing was delivered";

export interface ImageRef { id: string; sha256: string }

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/; // the file name comes from it, so nothing else passes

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

const withPaths = (text: string, files: string[]): string => `${text} [Pictures from the phone, open with Read: ${files.join(" , ")}]`;
const fileOf = (dir: string, ref: ImageRef, ext: "jpg" | "png"): string => path.join(dir, `${ref.sha256.slice(0, 32)}.${ext}`);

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
  // Both extensions are equally long, so the final length is known before the download.
  if (withPaths(text, refs.map((r) => fileOf(dir, r, "jpg"))).length > REMOTE_LINE_MAX) return { ok: false, reason: TEXT_TOO_LONG };
  let bodies: Array<Buffer | undefined>;
  try {
    bodies = await Promise.all(refs.map((r) => fetchImage(r.id)));
  } catch (e) {
    return { ok: false, reason: `${PICTURE_NOT_READ} (${e instanceof Error ? e.message : String(e)})` };
  }
  const files: Array<{ file: string; bytes: Buffer }> = [];
  for (const [i, ref] of refs.entries()) {
    const bytes = bodies[i];
    if (!bytes) return { ok: false, reason: PICTURE_GONE };
    if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256) return { ok: false, reason: PICTURE_CHANGED };
    const ext = extensionOf(bytes);
    if (!ext) return { ok: false, reason: PICTURE_TYPE };
    files.push({ file: fileOf(dir, ref, ext), bytes });
  }
  try {
    dropOld(dir, now);
    for (const { file, bytes } of files) writePrivateTextAtomic(file, bytes);
  } catch {
    return { ok: false, reason: PICTURE_NOT_SAVED }; // the error text holds the path
  }
  return { ok: true, text: withPaths(text, files.map((f) => f.file)) };
}
