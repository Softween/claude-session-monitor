// Builds the two bundles of the extension: the loader VS Code starts and the runtime it loads (src/extension.ts).
// `--watch` rebuilds both on every change, unminified and with source maps.
import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const common = { bundle: true, format: "cjs", platform: "node", logLevel: "info", minify: !watch, sourcemap: watch };
const bundles = [
  { ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
  { ...common, entryPoints: ["src/runtime.ts"], outfile: "dist/runtime.js", alias: { vscode: "./src/vscodeShim.cjs" } },
];
for (const bundle of bundles) {
  if (watch) await (await esbuild.context(bundle)).watch();
  else await esbuild.build(bundle);
}
