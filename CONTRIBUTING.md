# Contributing

Thanks for your interest. This is a small, focused VS Code extension; PRs and issues
are welcome.

## Setup

```bash
npm install
npm run watch     # rebuild on change
```

Press `F5` in VS Code to launch an Extension Development Host with the extension loaded.

## Useful scripts

- `npm run build` — esbuild bundles to `dist/extension.js` (the loader VS Code starts) and `dist/runtime.js`
  (everything else; it never imports the real `vscode` module, the loader hands it the API)
- `npm run verify` — run the pure data layer (`src/core.ts`) against your real
  transcripts (no `vscode` dependency), handy for debugging state resolution
- `npm run package` — produce a `.vsix`
- `npm run smoke` — load the built bundles with a fake `vscode`, refresh, swap the runtime 22 times, close
- `npm run stage` — build, smoke test, then stage `dist/runtime.js` for windows that are open (next section)

## Trying a build in an open window

Set `claudeSessionMonitor.dev.runtimeDir` (user settings) to an absolute folder path and run
`npm run stage -- <folder>`; without a folder it stages in `~/.claude/session-monitor/runtime`. An open window
looks there every 5 s and takes the build over while no tab automation, remote command, account switch or window
reload is under way, without a restart of the extension host. When the new build throws, does not list the sessions
within 30 s, or a stage of its first refresh fails, the window goes back to the build before and marks the new one as
bad; staging it again retries it. `csm-debug.log` has a `runtime:` line for each of these. The new build starts as after
a window reload: a list filter is off again, a usage warning may come a second time.

Only `dist/runtime.js` changes this way. A change to `package.json`, the loader (`src/extension.ts` and what it
imports) or `RUNTIME_API` (`src/loadRuntime.ts`) needs an installed version and a new window.

## Guidelines

- Keep `src/core.ts` free of any `vscode` import so it stays unit-testable.
- The macOS-only pieces (official usage via keychain, native notifications, auto-resume
  keystrokes) should degrade gracefully on other platforms. Cross-platform
  implementations are very welcome.
- Run `npm run build` before opening a PR; CI builds and packages on every push.

## License

By contributing you agree your contributions are licensed under the [MIT License](LICENSE).
