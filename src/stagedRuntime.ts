/**
 * A folder with one staged build of the runtime, for a window that is open: `npm run stage` writes it
 * (stageCli.ts), the loader reads it when claudeSessionMonitor.dev.runtimeDir names the folder.
 *   manifest.json      which build, for which loader (RUNTIME_API), staged when; written last
 *   runtime-<sha>.js   the build
 *   bad-<sha>.txt      why a window went back from it: no window takes it until it is staged again
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ensurePrivateDir, writePrivateTextAtomic } from "./kernel/privateFiles";
import { RUNTIME_API, buildOf, type Build } from "./loadRuntime";

interface Manifest {
  apiVersion: number;
  version: string;
  sha256: string;
  stagedAt: string;
}

const MANIFEST = "manifest.json";
const buildFile = (dir: string, sha: string): string => path.join(dir, `runtime-${sha}.js`);
const badFile = (dir: string, sha: string): string => path.join(dir, `bad-${sha}.txt`);

/** The code runs with the rights of this user, so nobody else may be able to change it. Owner and mode only: Node shows no ACL, stageRuntime removes them. */
function onlyMine(what: string, st: fs.Stats): void {
  if (!process.getuid) throw new Error("on this system it cannot be told who may write to it");
  if (st.uid !== process.getuid() || (st.mode & 0o022) !== 0) throw new Error(`${what} belongs to another user or others can write to it`);
}

function readMine(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    onlyMine(path.basename(file), fs.fstatSync(fd));
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function parseManifest(raw: string): Manifest {
  const m = JSON.parse(raw) as Partial<Manifest> | null;
  if (m?.apiVersion !== RUNTIME_API) throw new Error(`it is made for loader API ${String(m?.apiVersion)}, this loader has ${RUNTIME_API}`);
  if (typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error("the manifest has no SHA-256");
  if (typeof m.version !== "string" || !/^[\w.+-]{1,80}$/.test(m.version)) throw new Error("the manifest has no version");
  if (typeof m.stagedAt !== "string" || Number.isNaN(Date.parse(m.stagedAt))) throw new Error("the manifest has no date");
  return m as Manifest;
}

/** Reads the folder again on each call; the same build is the same object until it is staged again. `installedMs`: a build staged before that is older than what is installed. */
export function stagedRuntimes(installedMs: number): (dir: string) => Build | string {
  let last: { raw: string; build: Build } | undefined;
  return (dir) => {
    try {
      if (!path.isAbsolute(dir)) throw new Error("dev.runtimeDir is not an absolute path");
      onlyMine("the folder", fs.statSync(dir));
      const raw = readMine(path.join(dir, MANIFEST)).toString("utf8");
      const m = parseManifest(raw);
      if (Date.parse(m.stagedAt) <= installedMs) return `staged ${m.version} is older than the installed version`;
      if (fs.existsSync(badFile(dir, m.sha256))) return `staged ${m.version} failed before; stage it again to retry`;
      if (last?.raw === raw) return last.build;
      const file = buildFile(dir, m.sha256);
      const build = buildOf(file, readMine(file), m.version);
      if (build.id !== m.sha256) throw new Error(`${path.basename(file)} is not the build the manifest names`);
      last = { raw, build };
      return build;
    } catch (e) {
      return `nothing taken from the staging folder: ${e instanceof Error ? e.message : String(e)}`;
    }
  };
}

/** Tells every window, through a file beside the build, not to take it. */
export function markBad(build: Build, why: string): void {
  writePrivateTextAtomic(badFile(path.dirname(build.file), build.id), `${build.version}: ${why}\n`);
}

/** Stages `bytes`; the builds staged before go, a window that runs one of them has it in memory. */
export function stageRuntime(dir: string, bytes: Buffer, baseVersion: string, nowMs: number): Manifest {
  ensurePrivateDir(dir);
  if (process.platform === "darwin") execFileSync("/bin/chmod", ["-N", dir]); // an ACL would let others in past the mode, and into each new file
  const sha256 = buildOf("", bytes, "").id;
  const manifest: Manifest = { apiVersion: RUNTIME_API, version: `${baseVersion}+${sha256.slice(0, 8)}`, sha256, stagedAt: new Date(nowMs).toISOString() };
  writePrivateTextAtomic(buildFile(dir, sha256), bytes);
  fs.rmSync(badFile(dir, sha256), { force: true });
  writePrivateTextAtomic(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const name of fs.readdirSync(dir)) {
    if (/^(?:runtime|bad)-[0-9a-f]{64}\.(?:js|txt)$/.test(name) && !name.includes(sha256)) fs.rmSync(path.join(dir, name), { force: true });
  }
  return manifest;
}
