/**
 * `npm run stage [-- <folder>]`: puts dist/runtime.js where a window whose claudeSessionMonitor.dev.runtimeDir names the
 * folder takes it over (stagedRuntime.ts). With --verify it also watches the windows and goes back when one got worse
 * (stageVerify.ts).
 */
import * as fs from "fs";
import * as path from "path";
import { MONITOR_DIR } from "./core";
import { stageRuntime } from "./stagedRuntime";
import { stageAndVerify } from "./stageVerify";

const args = process.argv.slice(2);
const dir = path.resolve(args.find((a) => !a.startsWith("--")) ?? path.join(MONITOR_DIR, "runtime"));
const { version } = JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string };
const bytes = fs.readFileSync("dist/runtime.js");
if (args.includes("--verify")) void stageAndVerify(dir, bytes, version, console.log).then((code) => process.exit(code));
else console.log(`staged ${stageRuntime(dir, bytes, version, Date.now()).version} in ${dir}`);
