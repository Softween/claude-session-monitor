/** Files only this user can read, written in one step: a reader never sees half of one. */
import * as fs from "fs";
import * as path from "path";

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* chmod is best-effort on platforms without POSIX modes */
  }
}

export function writePrivateTextAtomic(file: string, text: string | Uint8Array): void {
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best-effort on non-POSIX filesystems */
    }
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp may not have been created */
    }
    throw error;
  }
}
