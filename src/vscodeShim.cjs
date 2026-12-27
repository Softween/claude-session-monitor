// `vscode` inside dist/runtime.js (esbuild --alias): the API object the loader hands over while the bundle loads (loadRuntime.ts).
module.exports = globalThis[Symbol.for("claudeSessionMonitor.vscode")];
