/** `npm run stage [-- <folder>]`: puts dist/runtime.js where a window whose claudeSessionMonitor.dev.runtimeDir names the folder takes it over (stagedRuntime.ts). */
import * as fs from "fs";
import * as path from "path";
import { MONITOR_DIR } from "./core";
import { stageRuntime } from "./stagedRuntime";

const dir = path.resolve(process.argv[2] ?? path.join(MONITOR_DIR, "runtime"));
const { version } = JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string };
const staged = stageRuntime(dir, fs.readFileSync("dist/runtime.js"), version, Date.now());
console.log(`staged ${staged.version} in ${dir}`);
