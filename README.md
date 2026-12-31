<div align="center">

# Agent Session Monitor: Claude + Codex

**See Claude Code and Codex sessions in one VS Code panel: what is working, what
needs you, what ended, and which provider each session belongs to.**

[![Marketplace](https://img.shields.io/visual-studio-marketplace/v/softween.claude-code-session-monitor?label=Marketplace&color=3794ff)](https://marketplace.visualstudio.com/items?itemName=softween.claude-code-session-monitor)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/softween.claude-code-session-monitor?color=3fb950)](https://marketplace.visualstudio.com/items?itemName=softween.claude-code-session-monitor)
[![CI](https://github.com/Softween/claude-session-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/Softween/claude-session-monitor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

<img src="https://raw.githubusercontent.com/Softween/claude-session-monitor/main/media/hero.png" alt="Agent Session Monitor panel for Claude and Codex" width="380">

</div>

## Why

When Claude Code and Codex are both part of your workflow, their sessions live in
different products and expose different metadata. It becomes easy to miss an
approval, forget an idle session, or assume one provider exposes a number that it
does not.

Agent Session Monitor keeps both providers visible while preserving those
differences instead of flattening them into misleading data.

## Features

- **One provider-aware session list** — filter All / Claude / Codex, group sessions
  by Limited / Waiting / Your turn / Working / Ended, and keep provider-qualified
  session identities distinct.
- **Official Codex integration** — launches the configured Codex CLI as
  `codex app-server --stdio` and uses its supported thread and account-usage
  methods. It does not scrape the Codex state database.
- **Precise live state through provider hooks** — small lifecycle records add exact
  working, waiting, permission-request, and ended signals for each provider.
- **Honest provider-specific usage** — Claude transcript usage and Anthropic account
  gauges stay Claude data; Codex rate-limit/account totals stay Codex data.
- **Several Macs in one list** — with macpair linking Macs, the other Macs' sessions
  join the list, every row names its computer (orange: the one this window runs on) and a strip filters by computer. A
  session whose tab is in the window of another Mac says so (`rack · tab on desk`), and one whose command works on
  another Mac over ssh names that one too (`rack → desk`). Every
  window writes the sessions open in any window of its Mac to
  `~/.claude/session-monitor/panel/rows.json` for the other Macs. Without macpair there is no such file and no strip.
  With remote-tab, a click on such a row opens the session's tab in this window while its process stays on its Mac,
  a session at work when its turn is over (or at once, which ends the turn),
  and its ✕ ends the session over there and closes its tab.
- **Provider-aware actions** — switch provider from the title bar, jump to matching
  tabs, move an idle session here from another window, open transcripts when
  available, or resume a selected session in a terminal.
  Claude-only bulk model/effort/resume sweeps remain explicitly Claude-only.
- **CPU/RAM and attention signals** — process-tree resource sampling, Activity Bar
  badges, transition notifications, and stuck-session warnings where the provider
  exposes enough process metadata.
- **Safe degradation** — either provider can be disabled, unavailable, or missing
  hooks without hiding the other provider.

## Install

### From the Marketplace

Search **"Agent Session Monitor: Claude + Codex"** in the Extensions view, or
upgrade/install it with the existing Marketplace identifier:

```bash
code --install-extension softween.claude-code-session-monitor
```

The Marketplace id is intentionally unchanged, so existing Claude Session Monitor
installations upgrade in place.

### Provider prerequisites

- **Claude:** install and sign in to Claude Code if you want Claude sessions.
- **Codex:** install and sign in to the Codex CLI, then confirm `codex --version`
  works in the environment VS Code inherits. If it does not, set
  `claudeSessionMonitor.codexExecutable` to the absolute executable path.

Either provider can be disabled independently in Settings.

### Install the provider hooks

The official Codex app-server and Claude transcript discovery provide baseline
metadata without hooks. The hooks add the exact lifecycle signals needed for
working, waiting-for-input/permission, and ended state.

From a source checkout:

```bash
git clone https://github.com/Softween/claude-session-monitor.git
cd claude-session-monitor
bash scripts/install.sh
```

The installer is idempotent and:

- copies the shared hook implementation into `~/.claude/session-monitor/`;
- merges Claude lifecycle hooks into `~/.claude/settings.json`;
- merges Codex lifecycle hooks into `~/.codex/hooks.json`;
- writes provider-scoped status files under `~/.claude/session-monitor/` and
  `~/.codex/session-monitor/`;
- backs up a config before changing it and preserves already-installed hook command
  strings; bounded timeout updates may still require Codex trust to be reviewed again;
- refuses to modify malformed settings, writes valid changes atomically, and keeps
  monitor directories/status records private (`0700` / `0600`).

### Review Codex hook trust

Codex requires new or changed hooks to be reviewed before they run. Installation
also bounds hook timeouts, which changes the trusted hook definition when migrating
an older entry. After installation, open Codex and run:

```text
/hooks
```

Inspect every Agent Session Monitor lifecycle hook shown as added or modified and
approve it only if it points to the expected local `session-monitor/hook.py`. Do
not bypass hook trust globally. An added or modified hook remains inactive until
this review is complete. Then start a new Codex session and reload the VS Code
window.

Claude auto-resume and bulk-input actions need a one-time macOS Accessibility
permission for VS Code. The Codex app-server integration itself does not need that
permission. They type only while macOS reports the Claude Code prompt input as the
focused element. VS Code builds the accessibility tree that answer comes from only
when asked, so when the focus read names no element they ask for it (Electron's
`AXManualAccessibility` on the VS Code process), read the focus again for up to
8 s and withdraw the request once the typing is over. A session skipped in a sweep
because the focus was elsewhere gets one more try after the rest of the queue.

## How it works

The extension normalizes provider observations into one UI while retaining
provider-qualified ids and capability flags.

### Claude provider

1. Lifecycle records in `~/.claude/session-monitor/<id>.json` provide exact state
   and, when available, the dedicated worker PID.
2. Bounded tails of `~/.claude/projects/.../<id>.jsonl` provide titles, recent
   conversational state, limit detection, models, and real transcript usage.
3. Anthropic account gauges are fetched with the local Claude credential on macOS.
   Multi-account tokens are stored only in VS Code Secret Storage.

### Codex provider

1. The extension launches the configured executable as
   `codex app-server --stdio`.
2. It uses the official local JSON-RPC interface for thread listing, thread state,
   rate limits, and account usage. It does not read or reverse-engineer Codex's
   SQLite state database.
3. Codex hooks write small provider-scoped lifecycle records to
   `~/.codex/session-monitor/<id>.json`, adding exact waiting/permission and
   process signals where available.
4. The first row of a session's own record names the ChatGPT user who created it, the
   account Codex resumes it on. Its email comes from the `auth.json` of the Codex logins
   on this computer (`~/.codex`, `~/.codex-*`, `codexExtraHomes`); only the user id and
   the email are used, never a token.

> **No invented Codex per-session tokens:** the Codex app-server methods used here
> can expose account rate-limit gauges and account-level usage, but they do not
> currently provide a trustworthy token total for each individual session. Codex
> session rows therefore leave that value unavailable. The extension never copies
> Claude totals, divides an account total across sessions, or labels an estimate as
> measured usage.

### Privacy

- No telemetry.
- Codex communication stays on local stdio with the official Codex app-server.
- Claude's account-usage request is a read-only request to Anthropic using the
  locally stored Claude credential; the token is never logged.
- Before a Claude login is saved under an account (multi-account, below), one more
  read-only request asks Anthropic's profile endpoint which account that login belongs
  to. Only the account id in the answer is used.
- **Multi-account**: with `trackAllAccounts` on (default), each login's OAuth tokens
  (access and refresh token) are kept in **VS Code Secret Storage** (your OS keychain — same protection as the
  original) so the panel can keep refreshing the account you logged out of; account
  identity (uuid + email) lives in `~/.claude/session-monitor/accounts.json`. Tokens
  never touch plain files or logs, unless the optional claude-switch integration
  below is active (it shares a `0600` file vault). Disable the setting to stop this, and run
  **Agent Sessions: Forget Other Claude Accounts** to delete anything already stored.
  VS Code keeps these secrets on the computer you sit at, also for a remote window
  (Remote-SSH), so a remote window stores its logins under keys that name the computer it
  runs on: logins never pass from one computer to another.
- Hook files contain bounded status metadata, not full transcripts. Codex prompt
  text is not copied into its status file. Provider monitor directories are `0700`
  and status records are atomically replaced as `0600`.
- CPU/RAM come from a local `ps`; Claude bulk-input automation uses local
  `osascript` keystrokes.

## Compatibility with 1.x

Version 2 changes the product name, not its installed identity:

- package name remains `claude-code-session-monitor`;
- publisher remains `softween`;
- Marketplace id remains `softween.claude-code-session-monitor`;
- command, setting, and view ids retain the `claudeSessionMonitor.*` namespace;
- the Activity Bar container id remains `claudeSessionMonitor`.

Existing keybindings, workspace settings, Marketplace upgrades, and extension
automation therefore continue to work. New provider-aware commands use the same
legacy namespace: `claudeSessionMonitor.toggleProvider` and
`claudeSessionMonitor.resumeSession`.

## Configuration

All settings are under `claudeSessionMonitor.*`:

| Setting | Default | Description |
|---|---|---|
| `enableClaude` | `true` | Enable the Claude provider |
| `enableCodex` | `true` | Enable the Codex provider |
| `codexExecutable` | `"codex"` | Machine-level executable used for the local Codex app-server |
| `codexPollSeconds` | `5` | Codex app-server refresh cadence (minimum 3 seconds) |
| `notifyOnWaiting` | `true` | Notify when a session starts waiting for you |
| `notifyOnLimited` | `true` | Notify when a session hits a limit |
| `notifyOnDone` | `false` | Notify when a session finishes its turn |
| `notifyOnClosed` | `false` | With `closingStatusMarkers` on: one native notification when a session last seen with a ⏳ line ends a later turn with ✅ (finished) or 🟡 (waits for you) |
| `closingStatusMarkers` | `false` | On a Your turn row, show ✅ / ⏳ / 🟡 instead of the dot when the final reply ends with a line starting with that marker (done, waiting on a background job, needs your decision). A ⏳ row moves to an **In background** group right after Your turn, soonest finish first (finish time read from `bitiş ~HH:MM`, also `finish` / `due`), and returns to Your turn flagged late 5 min past that time, or after 90 min idle without one (it stays In background while the `continuityChannel` daemon follows it). Turn on only if your assistant is told to end every turn with such a line |
| `nativeNotifications` | `true` | Native macOS notification on limit/waiting |
| `stuckAlertMinutes` | `5` | Alert when a working session is silent this long (0 = off) |
| `cpuHogThreshold` | `60` | CPU% above which a session is flagged 🔥 |
| `resumeAutoType` | `true` | Auto-type resume + Enter (needs Accessibility) |
| `resumePrompt` | `"resume"` | Text typed during a resume sweep |
| `resumeStaggerSeconds` | `60` | Seconds between sessions in a resume sweep |
| `tabAutomation` | `true` | Master switch for everything that shows, moves or types into tabs on its own: `wakeDeadTabs`, `continuityChannel`, the resume and command sweeps, `autoResumeAfterReset` and remote typing (each still needs its own setting). Off stops them all at once, a wake, tab restore or sweep in progress included. They also stay off while the Claude Code extension lacks a command they call or its session tabs are not `claudeVSCodePanel` webviews; the Sessions view then says so. Tab wakes (`wakeDeadTabs`, `continuityChannel`) also wait while macOS reports memory pressure (warn or worse) and stop at 3 per 5 minutes per window, backing off after a refusal; user settings only |
| `wakeDeadTabs` | `false` | After a restart, briefly activate each restored Claude Code tab whose session stopped on a usage limit (last reply a 429 API error, at most 24 h old) so its process runs again, then restore your tabs and focus. Uses Claude Code's `claude-vscode.editor.open`; user settings only. **Wake limit-stopped tabs now** runs it at once |
| `continuityChannel` | `false` | The window end of the `continuity` daemon (part of the `~/.claude` tooling, not of this extension), which decides which dormant Claude Code tabs are owed a resume after a restart. When on, the monitor reads the daemon's requests for this window from `~/.claude/state/continuity/requests.json` every 10 s and makes each session's existing tab (label = the request's title) the active tab of its group, ahead of the `wakeDeadTabs` wakes: one tab per step, only while the window is unfocused or you are idle, then your tabs and focus come back. In a Remote-SSH window "idle" is the time the daemon reads from the keyboard of the computer in front of you (`idle` in `requests.json`, at least a minute). A session cut in the middle of a turn, or a late ⏳ one, is listed In background while the daemon follows it, and in Your turn once it gives up. It never creates a tab or types anything, gives each request two tries and writes a heartbeat with the results to `~/.claude/state/continuity/ext/`. Independent of `wakeDeadTabs`; user settings only. Without the daemon it does nothing |
| `restartGuard` | `false` | When on, keep a small **Claude restart guard** tab (`Restart stops Claude sessions.claudeguard`) open in the first editor group. While it is open, VS Code asks **Please confirm restart of extensions.** before it restarts extensions (to apply an extension update, say), because that restart stops every Claude Code session in the window. Window reloads and VS Code restarts are not covered. When a window opens the guard tab is shown once, so VS Code loads it, and the tab you had open comes back |
| `restartGuardStyle` | `"tab"` | How `restartGuard` keeps VS Code asking: `"tab"` keeps the guard tab open; `"hidden"` opens no tab and keeps a debug session named **Claude restart guard** running instead, which runs nothing (VS Code also asks while a debug session runs). Four things stay visible with `"hidden"`: the Run and Debug icon shows a `1` badge, the Run and Debug view shows its debugging panes, empty, in place of its start page, the status bar gets VS Code's small debug item once a session has started (`debug.showInStatusBar` set to `never` hides it), and F5 does not start a debug run while it runs (**Run > Start Debugging** in the menu bar still does). When you confirm a restart with **Restart Anyway**, VS Code reports "Debug adapter process has terminated unexpectedly (Extension host shut down)" once, and the guard starts again with the new extension host. A session you stop starts again; when it cannot start, or ends within 5 s of starting 3 times in a row, the tab is used until the next change of either setting or the next window start. An untrusted workspace uses the tab until it is trusted |
| `dailyReload` | `false` | Run **Developer: Reload Window** on its own once the window has been open `dailyReloadAfterHours` or the Claude Code tabs hold `dailyReloadMemoryGB`, to give back the memory a long-open window collects. A reload stops every Claude Code session in the window; each comes back when its tab is shown. It waits until none of this window's sessions has been working for 2 minutes (one may be, after 2 hours over the memory limit), no tab wake or resume sweep runs and keyboard and mouse have been idle `dailyReloadIdleMinutes` (an unreadable idle time never reloads), then shows a notification with a **Not now** button (waits an hour) and reloads 20 s later if the moment is still calm. For about half a minute after the reload a text tab stands in front of the Claude Code tabs, because VS Code would otherwise often keep the old process and its memory; it closes by itself. With `workbench.editor.limit.enabled` on or `workbench.editor.focusRecentEditorAfterClose` off the window reloads without it. User settings only |
| `dailyReloadAfterHours` | `20` | Hours the window's extension host must have run (since the last window start or reload) before `dailyReload` reloads it; minimum 0.01 |
| `dailyReloadIdleMinutes` | `5` | Minutes of keyboard and mouse idle time (macOS HID idle; in a remote window, the time since this window was last used) `dailyReload` waits for |
| `dailyReloadMemoryGB` | `5` | GB the Claude Code tabs may hold before `dailyReload` reloads the window ahead of its hours; `0` switches this limit off. One process draws the Claude Code tabs of a window, and several windows can share it; the memory footprint (macOS) of the largest one is read once a minute by a local window, and a remote window uses that value, so it needs a local window of the same VS Code open. Counts from 4 hours after the window's last start or reload, from 1 hour at 6.5 GB or more. The window with more loaded Claude Code tabs (tabs shown since the window started) reloads first, another one only if the memory is still over the limit afterwards. After 2 hours over the limit without a calm moment, that first window reloads with one session still working, whose command is cut off; keyboard and mouse must be idle all the same. From 6.5 GB (or this limit, when higher) it also shows one notification per start, from the fifth minute on, in Turkish with `closingStatusMarkers` on, whose **Reload window** button reloads at once and cuts off the sessions that work. An unreadable value never reloads |
| `crashReload` | `true` | Run **Developer: Reload Window** on its own when the renderer that draws the window's Claude Code tabs crashes and leaves them plain grey (the Claude Code tabs of all windows share one process; Reload Webviews cannot bring them back). Watches VS Code's crash reports and those of macOS every 10 s, in a remote window those of the computer that shows it (macOS); a renderer crash while the window has a Claude Code tab gives a notification with a **Not now** button (asks again after 10 minutes) and reloads 20 s later. Within 10 minutes of an automatic reload it asks first. User settings only |
| `resourceSampleMs` | `8000` | CPU/RAM sampling interval |
| `pollIntervalMs` | `1500` | Status refresh interval |
| `recentScanMaxAgeHours` | `6` | Show sessions active within the last N hours |
| `hideEndedAfterMinutes` | `30` | Hide ended sessions after this long |
| `workspaceOnly` | `false` | Only show this workspace's sessions |
| `trackAllAccounts` | `true` | Remember each Claude login + refresh non-active accounts in the background |
| `autoRotate` | `false` | Auto-switch to the account with the most headroom when the active one is nearly spent |
| `rotateAtPercent` | `90` | Usage percent at which auto-rotate may switch (50-100) |

## Account rotation (multiple logins)

1. Log in once with each account (`claude /login`) while the extension is running, so
   its token is captured in VS Code Secret Storage.
2. Switch from the account names in the Usage limits panel, the command
   **Agent Sessions: Switch Claude account**, or **Switch to Claude account with most
   headroom** (the star marks that account). Enable `autoRotate` to switch
   automatically at `rotateAtPercent` usage.
3. Inactive accounts stay usable because the extension refreshes their tokens in the
   background. If an account's token has fully expired it shows "needs /login".

Only Claude Code's own login is switched (the keychain item `Claude Code-credentials`
and the identity in `~/.claude.json`); nothing else on your machine is touched. New
Claude Code sessions use the new account, running sessions switch at their next token
refresh. macOS only.

## Limit burn

The **Burn** tab at the bottom of the Usage limits view ranks Claude sessions by how fast they spend your subscription
limits over the last 5m, 15m, 1h or 5h. Subagent work counts toward the session that
started it, and each row names what drives the burn (subagents, a large context, cache writes).

- `+18%/h` is the session's pace over the last 5 minutes, in points of the 5-hour limit
  per hour. `≈ 23%` is how much of the 5-hour limit it used in the selected window.
- These are estimates: Anthropic does not publish how subscription limits weigh tokens,
  so tokens are weighted by API list prices as a proxy and scaled against the account's
  own 5-hour gauge. Until that gauge has moved 3 points, figures stay in API-equivalent
  dollars.

Terminal view: `npm run burn -- [--window 5m|15m|1h|5h] [--once] [--json]`.

## Remote bridge (optional)

Off by default. When you run a relay that implements the `/fleet/*` routes, the extension can mirror the panel to it and take a few commands back, so a phone app or another client can see your sessions.

1. Set `claudeSessionMonitor.remote.url` in your **user** settings to the relay's base URL, without a trailing `/fleet` (for example `https://<your-relay>/`). It must be `https://` (plain `http://` only for `localhost` / `127.0.0.1`). Workspace settings are ignored for `remote.url` and `remote.host`, so a repository cannot redirect the bridge.
2. Run **Agent Sessions: Set remote bridge token** and paste the relay's bridge token. It is kept in VS Code Secret Storage, bound to the URL's origin: if you later point `remote.url` at another origin the bridge stays off until you set the token again. An empty input clears it.
3. Optional: `claudeSessionMonitor.remote.host` names this machine (default: the OS host name). Each machine needs its own name: two under one name overwrite each other's list. In a Remote-SSH window VS Code hands over the setting of the computer in front of you, so a machine you reach over SSH takes its name from the first line of `~/.claude/state/fleet-chat/host`, or its OS host name. Where that file exists it wins over the setting.
4. Optional: set `claudeSessionMonitor.remote.acceptCommands` to `true` in your user settings (off by default) to let the bridge run commands. `claudeSessionMonitor.remote.allowedCommands` lists the command types that run (by default every type but `send`, `newSession` and `switchAccount`); `claudeSessionMonitor.remote.typeFallback` (off by default) lets a `send` or `resume` type into a tab.

5. Optional: `claudeSessionMonitor.remote.tokenCommand` (user settings; an array: the program's absolute path, then its arguments) prints the token, for example from your password manager. VS Code keeps the token on the computer in front of you, for its Remote-SSH windows too, so on another computer the bridge has none; with this setting each open window runs the command at its start, without a shell, until one stored a token the relay accepts. Until then the token goes to whatever `remote.url` names and is bound to no origin, so set the URL first. A token you clear stays cleared on that computer. The setting is not synced.

With both the URL and the token set, the extension:

- posts a snapshot (sessions, accounts, a CPU / memory sample) to `POST <url>/fleet/ingest` when it changes, at most every 10 s, plus a heartbeat every 2 minutes;
- long-polls `GET <url>/fleet/commands?host=<host>&wait=25&features=send-images,interrupt` (about one request every 25 s) and, when step 4 allows them, runs `resume`, `kill`, `interrupt`, `resumeAll`, `switchAccount` (`best`, an account id or email), `send` (a message into a running Claude session), `newSession` (a new Claude session in one of the snapshot's `allowedCwds`), `autoResume` (one limited session in or out of the auto-resume sweep) and `answer` (an answer to a waiting AskUserQuestion), then posts each result to `POST <url>/fleet/commands/<id>/result`.

A `send` takes exactly one path: the session's VS Code terminal (matched by its process tree or name, else the terminal this window resumed the session in); else keystrokes into its Claude Code tab (made active first), only when this VS Code window is focused, the tab is the window's one tab matching the title (exactly, or as Claude Code's 24-character `…` cut of it, and no other listed session's) and VS Code is the frontmost app; else the session's local `uds-messaging` inbox. Text written, typed or sent to the inbox is refused when it has control characters, starts with `!`, `/` or `#`, or is longer than 2000 characters. A `send` can carry up to 4 pictures (`images: [{id, sha256}]`, inside the signed arguments, then signed as `v: 2` so that an older version refuses it): the bridge fetches each from `GET <url>/fleet/uploads/<id>` (JPEG or PNG, at most 5 MB), checks its SHA-256, saves it in `~/.claude/state/fleet-inbox/` (0600; the next picture drops those older than 7 days) and ends the message with the paths; when one picture is missing, changed or cannot be saved nothing is delivered. Snapshots and polls advertise both features as `["send-images", "interrupt"]`.

An `interrupt { sessionId }` stops the running Claude Code turn and keeps the session open for the next message. It needs `crossSessionInbound: "accept"` in Claude Code and this version of `scripts/hook.py` on `UserPromptSubmit`. With an older `hook.py` the stop is refused. Any window can run it through the session's inbox. With `text`, it cuts the turn and sends that message immediately, or just sends it if the session is idle. The same input and picture rules as for `send` apply, and it needs `send` in `claudeSessionMonitor.remote.allowedCommands` as well as `interrupt`: with the default list the phone can stop a turn, not write into it.

The bridge sends SIGTERM only to a foreground Bash process group it can identify, and only after the session queued the message. Background commands and subagents keep running. If a command is still open after 15 seconds, the phone reports that the stop or message will take effect when the command ends.

A command older than 2 minutes is answered `expired`, one that runs past 60 s `timed out`, and apart from the device confirmation below no remote command opens a prompt here. While `claudeSessionMonitor.remote.acceptCommands` is off the snapshot uploads continue but every command is answered with `remote commands disabled on this Mac`; a type missing from `claudeSessionMonitor.remote.allowedCommands` is answered with `<type> is not allowed on this Mac`; with `claudeSessionMonitor.remote.typeFallback` off nothing is typed into a tab. Secret-looking strings in uploaded titles and last lines are replaced with `[redacted]`.

Commands from a newly paired device run only after you confirm that device on this machine. Each command carries the id of the paired device that queued it, and the bridge runs it only when that device is allowed in `~/.claude/session-monitor/remote/devices.json` (0600 in a 0700 folder, shared by every window). A command without a device id, or from a device that is not in the file, is answered `device not confirmed on this Mac`; when the relay lists that device as paired (`GET <url>/fleet/tokens`), the window that got the command shows a notification with the device's pairing time, the first 8 characters of its id and its name. Nothing is decided until you choose **Review…** in that notification, which opens a dialog about the device that also says when a device you allowed earlier has the same name. In the dialog **Deny** is the default button (Return presses it) and answers the device's commands with `device denied on this Mac` from then on, **Allow** lets its later commands run (send the command again), and dismissing the notification or closing the dialog decides nothing: a later command shows the notification again, at most one per device in each window at a time. A Deny given in another window wins over an Allow from a notification or dialog opened before it. On the first start of a version with this check the devices the relay lists as paired before 2026-11-21 12:00 UTC are allowed without a prompt and later ones are asked about as above; a list that goes missing after that refuses every command with `device list missing on this Mac`. Until that list has been read commands are answered `device check pending`. While the file cannot be read as a device list, every command is answered `device list unreadable on this Mac`. To withdraw a device, revoke it on the relay or set its `state` to `denied` in the file.

Every command must also be signed by that device: `signed` is one JSON text (`v: 1`, a nonce, the device id, the target host, the command type, its arguments and the time in ms) and `sig` the Ed25519 signature of its UTF-8 bytes in base64. The relay passes both on unchanged. The bridge verifies them against the key pinned when you chose **Allow**, refuses a time more than 5 minutes off this machine's clock and a nonce it has seen, and answers an unsigned command `command not signed`.

A `newSession { cwd, text? }` runs only when `cwd` is exactly one of the snapshot's `allowedCwds`: the workspace folders of VS Code windows that trust their workspace, plus the folders of sessions seen in the last 7 days inside one of them (newest first, at most 30), and only those inside a folder listed in `claudeSessionMonitor.remote.allowedCwds`. When `cwd` is the window's one workspace folder it opens a new Claude Code editor tab there with the optional first message (same rules as `send`, at most 4 KB) in its input, takes the session id from the tab's new `claude` process (a child of this extension host), and presses Enter by keystroke under the `send` typing rules; with a first message this needs `remote.typeFallback`, this window focused and VS Code frontmost, and the answer says when the message waits in the tab's input instead. Otherwise it starts `claude --session-id <new id>` by its absolute path in a new background terminal in that folder, and writes the optional first message only after the session's `SessionStart` hook record appears; a session that has not started after 35 s has its terminal closed. Either way Enter is pressed again every 2 s, for up to 20 s, until the transcript shows the message, because claude drops an Enter that arrives while its startup hooks run. Without a first message the new session is listed at once as Your turn (`waitReason` `idle`, titled `Session in <folder>`) and stays listed while its terminal's process runs.

The snapshot sends a session's title only when it is Claude's own session title (the transcript's `ai-title`), otherwise `Session in <folder>`; its `cwd` in full only when it lies inside a folder listed in `claudeSessionMonitor.remote.allowedCwds` (user settings only; absolute paths, or starting with `~/`), otherwise only the folder name; and each account email masked to its first character and domain (`a***@example.com`).

Each session row also says why it waits and where it works. `waitReason` (waiting and Your turn rows, else null): `question` while Claude's newest tool call is an AskUserQuestion without an answer, `permission` while the newest hook event is a permission prompt notification, otherwise `idle`. `git`: the branch and the number of changed files of the session's folder (`git status`, every 30 s) and, for a branch other than main / master / develop, its pull request with state and checks (`gh pr view`, every 3 minutes, at most 10 `gh` calls a minute); null outside a repository, `pr` null without `gh` or a pull request. `autoResume` (rows stopped by the 5-hour limit, else null, also on a row stopped by the weekly limit or by one model's own limit): `{enabled, at}`, whether the auto-resume sweep resumes this session after the limit resets and when the sweep is scheduled (epoch seconds). An `autoResume { sessionId, enabled }` command switches one such Claude session in or out of that sweep, also while `claudeSessionMonitor.autoResumeAfterReset` is off; the choice is shared by every window and ends once the session is no longer limited.

Answering a question from the phone needs `scripts/answer_hook.py` copied to `~/.claude/session-monitor/answer_hook.py` and registered in your Claude Code user settings with the matcher `AskUserQuestion` for `PermissionRequest` (timeout 610) and, for its log only, `PreToolUse` (timeout 5). In a session that runs in the Claude Code panel (or an Agent SDK host) the `PermissionRequest` hook runs next to the question dialog: it writes `~/.claude/session-monitor/answers/<session>.waiting.json` (0600) and waits up to 10 minutes; whichever answer comes first, the dialog's or the phone's, applies. While that marker is live and the transcript still shows the question open, the row carries `answerable: {deadline}` (epoch seconds). An `answer { sessionId, toolUseId?, answers }` command (`answers` maps each question text to an option label, labels joined with `, ` for a multi-select question, or a free text of at most 500 characters without line breaks; question texts and labels may also come redacted and cut the way the Agent Fleet chat tailer shows them) is checked against the marker and written as `<session>.answer.json` (0600) for the hook, which hands it to Claude. The reply is `Cevap iletildi`, or a Turkish reason such as `Mac'te cevaplandı` or `Süre doldu; soruyu Mac'te cevapla`. A terminal (`cli`) session never waits for the phone, and an `off` file in that answers folder turns the waiting off (the hook then only logs).

With several VS Code windows open, every window reports the same list: a session whose process ended while its tab stays open counts as open whichever window has the tab. Every window polls the relay and a command reaches whichever window asks first. A `send`, `resume` or `kill` needs the session's Claude Code tab or the terminal a window started or resumed it in, so a window that gets one for a session another open window holds hands it to that window (through a private inbox under `~/.claude/session-monitor/remote/`) and reports that window's result; that window checks the command against its own settings and confirmed devices first, and never asks about a device itself. When no other open window holds the session, or that window has not taken the command within 3 s, the command runs where it landed. A command id runs once: the same id again, in any window, is answered `already run`. A window runs one command at a time. A command has 60 s: then it is answered `timed out` and starts nothing more, and typing or an inbox message does not start with less than 10 s left.

`resumeAll` asks for confirmation on this machine before it types anything, unless nobody has used its keyboard or mouse for 20 s: then the sweep starts at once and types only while the input stays idle. Network errors back off from 2 s to 60 s. **Agent Sessions: Remote bridge status** shows the last push, the last poll and the last error. Clearing the URL or the token stops the bridge.

## Platform support

| Feature | macOS | Linux | Windows |
|---|:---:|:---:|:---:|
| Claude + Codex session list | ✅ | ✅ | ✅ |
| Codex official app-server metadata | ✅ | ✅ | ✅ |
| Claude per-session transcript tokens | ✅ | ✅ | ✅ |
| Codex per-session tokens | Not exposed | Not exposed | Not exposed |
| Per-session CPU / RAM | ✅ | ✅ | ⚠️ |
| Claude account usage gauges | ✅ | ➖ | ➖ |
| Native notifications + Claude bulk-input automation | ✅ | ➖ | ➖ |

Cross-platform support for the macOS-only pieces is welcome via PRs.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run package
```

`npm run build` bundles the loader VS Code starts (`src/extension.ts`) to
`dist/extension.js` and everything it runs (`src/runtime.ts`) to `dist/runtime.js`.
`npm run watch` rebuilds during Extension Development Host work. `npm run verify`
reads real local Claude transcripts and prints diagnostic session metadata; do not
use or share its output when transcript titles are sensitive.

## License

[MIT](LICENSE) © Softween

## Optional: claude-switch integration

This section applies only when the separate `claude-switch` CLI is installed at
`~/.claude/bin/claude-switch`; it is not part of this extension. Without that
executable the extension never runs it, never reads or creates
`~/.claude/state/claude-switch/`, shows no claude-switch block or badges, and keeps
refreshing inactive accounts itself as described under Account rotation.

### Shared vault with claude-switch
Passive (non-active) account tokens are read from the file vault of `claude-switch`: `~/.claude/state/claude-switch/vault/<accountUuid>.json` (directory mode 0700, files 0600, one JSON blob per account). The extension does not refresh them while that file exists, because refresh tokens rotate and two refreshers break each other.
If the vault lacks an account, the extension seeds it once per refresh token from its own SecretStorage (temp file in the same directory, then atomic rename, mode 0600), and only a login it stored on this computer; without the CLI vault at all it falls back to its own refresh. The active login is still captured from the login keychain as before.
When claude-switch's `config.json` says `"stores": "both"` or `"role": "second"` (a second Mac), the folder is `vault-own/` and the extension only reads it.

### claude-switch block
The top of the Usage Limits view shows what the `claude-switch` CLI is doing, read from `~/.claude/state/claude-switch/panel.json`: `claude-switch · <active email> · #<rank> · auto|PAUSED` and a muted `next:` hint, on every tab. A tab bar pinned to the bottom of the view switches between **Accounts** (the cards below), **Burn** (see [Limit burn](#limit-burn)), **Resets N** (each account's limit resets, with a Use button per kind), **Activity N** (the last 8 meaningful events with local time) and **Works N** (shown when a workspace or session folder lies inside a tree with `docs/workspace/plans`: one compact row per plan a live session works on with its sessions, running subagents and a mini bar of the stories done, plus an "all" row; a click opens a row for stories done, percent done and left, a chip per session that opens it and the next open story); the chosen tab is remembered per workspace. Account cards run from the login with the most room left to the one with the least (the fullest gauge of a row decides, full logins by their next reset, skipped ones last), anew with every update, and collapse to one header line (`#rank name`, status chip, worst gauge); the active one starts open, clicking a header toggles it, and both choices are remembered. Clicking never switches accounts: an open non-active card offers `Use this account`, which runs `claude-switch use <email>`. Accounts known only to claude-switch are added to the registry (no token) so their gauges show. Without fresh panel data the view behaves as before (name click switches, `Rotate`). If the file is missing or older than 10 minutes the block reads `claude-switch: no data`. The file holds no tokens.
