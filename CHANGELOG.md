# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and this project adheres to
[Semantic Versioning](https://semver.org/).

## Unreleased
- **A session at work on another Mac no longer sends you to the window there.** A click on one that waits for your answer opens it here and it asks again. One in the middle of a turn opens here by itself when the turn is over, or at once with "Open Now", which ends the turn there and goes on here. Needs the remote-tab that knows `--later` and `--force`.
- **A session stopped with Esc is your turn at once.** No hook runs on Esc, so its row went on saying "working", later "working (stalled?)", until its process started again or the next message came.
- The memory notice names 7.5 GB as the size at which the tabs can turn grey (was 8.3): the smallest seen, twice on 2026-12-31.
- **The count of loaded Claude Code tabs survives an update of the extension in a running window.** It started again at one, so with several windows the calm reload for memory could pick the one with fewer loaded tabs first.
- **The warning before the Claude Code tabs turn grey also comes in the first four hours.** The memory limit of `dailyReload` did not count for four hours after a reload, whatever the size, and neither did the notice from 6.5 GB. A busy window reached the crash size after 3.4 hours without a word. The notice now comes from the fifth minute on, and from 6.5 GB the calm reload waits one hour after the last one instead of four.
- **The row of a closed tab leaves the list at once.** It stood there until the process had ended, and for a session on another Mac until word of that had come over, up to minutes on a bad line. It now goes in the moment its tab closes, also while the session works, and the other Macs hear of it sooner. One that is still active two minutes later is listed again. A tab moved to another group is not a closed one.
- **A session of another Mac can be closed from its row.** Such a row had no close button, and one that was removed came back. With remote-tab installed it has a ✕: the session ends on its Mac and its tab closes there and here, while the conversation stays and can be opened again. The row goes with the click, and so does the tab of an idle session in this window; the other Mac is told behind that. When something would be lost with it (work under way, an unsent message that VS Code has saved, which takes it up to a minute, a command in the background, a wake-up), nothing is closed: the row comes back, and all of it stands beside "Close Anyway".
- **A session brought over from another Mac leaves no tab behind there.** The old tab stayed in the window of that Mac and kept its row as "your turn". The window that has it now closes it when remote-tab asks for that, by the session VS Code recorded for the tab, never by its name. A tab that went on with a new conversation after `/clear`, or was opened after the request, stays.
- **"Kill process" closes the session's tab too.** The tab stayed open without its process, and so did the row. The question before it now names the tab.
- **A row names the other Mac that does the work.** A session can stay on its Mac and hand a heavy command to another one over ssh; its row named only the first. The Mac label now adds where the command runs (`rack → desk`), also for the sessions of the other Macs. A command of less than ten seconds does not count.
- **The accounts are listed by the room they have left, most first.** They stood by plan price and then by claude-switch's rank, so a full login could be the second row. The fullest gauge of a row decides; full logins follow, the soonest reset first, then those that need a login, and skipped ones are last. The order is made anew with every update.
- **A row says when its tab is on another Mac.** The list goes by where a session runs, so one that remote-tab runs here for a tab on another Mac looked like any other, and its tab was not to be found here. The Mac label now adds where the tab is (`rack · tab on desk`), and so do the row's tooltip and the message after a click.
- **A click on a session of another Mac opens its tab in this window.** Its row only offered to switch windows. With remote-tab installed (a separate tool, like macpair) the tab now opens here and the process stays on its Mac. When the session may not move right now, for example in the middle of a turn, the message says why and still offers the other window.
- **A session that runs on another Mac with its tab here has one row, with that Mac's name.** The state comes from Claude Code's own record of it. The panel never resumes such a session in a terminal, does not count its tokens as this Mac's, and leaves its usage limit to the Mac it runs on. When its work went on in a new tab, the row says so (macpair's snapshot brings the mark).
- **A session that sleeps in a tab of another window is not opened a second time.** With its process ended to save memory it looked closed, so a click or Resume in Terminal started it again, and the next message in the first tab would have run the conversation twice. The panel now says which kind of tab has it and offers to switch windows.
- **A lost remote connection leaves no rows behind.** When an SSH window loses its connection for good, VS Code opens it again and keeps the old extension host for hours. That one went on reporting the tabs it had, so the other computers listed sessions with no tab. It now stops reporting once its editor no longer answers.
- **Another Mac's empty tabs are not in the list.** A Mac's own panel leaves out a tab nobody wrote in, but the panels of the linked Macs showed it as your turn, under a made-up name. They now show the same sessions as that Mac does.
- **No Codex setup hint where Codex was never used.** On a computer with Codex installed but no conversation in it, the panel kept asking to install and review its hooks. The hint now waits for the first conversation.
- **A ⏳ session whose process ended or started again no longer looks as if it still waited.** What it waited for ended with that process. Unless the continuity daemon brings it on, the row reads "interrupted" in Your turn two minutes later instead of an old finish time.
- **An empty conversation is not your turn.** A tab after `/clear`, or a new one nobody wrote in, kept its old name in Your turn for hours. It now leaves the list ten minutes after it was opened or cleared.
- **A session stopped by "You've reached your Fable limit" shows as limited.** Claude Code words one model's limit in two ways and only "You've hit your" was known, so such a session read as an API error.
- **A session stopped by a usage limit stays "limited" when a notification arrives.** Claude Code only records such a message and starts no turn, but its prompt hook runs, and the row changed to "working".
- **A local command no longer makes a finished session "working".** `/model`, `/clear` or a `!` command after the last answer started no turn, but the row changed to "working (stalled?)" and lost its ✅.
- **A click opens the session of that row, also when several tabs have the same name.** The tab was found by its name, and Claude Code cuts names after 24 characters, so a session without a running process could open another one's tab. The extension now reads from VS Code's own record which session each tab holds. Where there is no such record (a remote window), the name still decides. Waking a tab for the continuity channel goes by the same record, and a tab known to hold another session is never closed.
- **The panel checks itself.** Every 30 seconds each window looks where a click on each row would lead, and after a click whether that session came to the front. The counts are in the window's health file (`rowCheck`). A `/clear` in the tab right after the click counts for nothing.
- **Sleeping tabs are woken one at a time while the processor is overloaded.** From a load of 8 per core on, a window wakes one tab in 5 minutes instead of up to 10.
- **The list no longer keeps sessions that are gone.** A session whose process was killed writes no end, and its row stayed for hours as "your turn", "working" or "moved to a new tab", with nothing to open behind it. It now counts as closed, or waits as "your turn" or "interrupted" while its tab is still open. A session that ran without the hooks, also one that started again without them after it had ended, is told by Claude Code's own record of its processes.
- **Closing one of several tabs with the same name now removes its row.** Closed sessions took another session's tab of that name for their own. Each tab now stands for one session: a running one first, then the closed one used last.
- **Codex copies of Claude sessions are left out.** Codex can import Claude Code sessions, and each import had a second row, "live state unavailable". One you go on with in Codex is still listed.
- **Codex sessions that cannot be opened are left out.** Apps can run short conversations of their own through Codex, which keeps no file of them. Each stood under Your turn for hours as "session" and an id, and a click could neither show nor resume it.
- **A session that handed its work to a new tab stays in In background when it answers another session.** Only your own message, or a question it asks you, brings it back.
- **"working (stalled?)" no longer appears while a command runs.** A session that waited for a test or a build of its own was marked after two minutes. With a tool call open the mark now comes after 11 minutes, longer than a command may run.
- **The age of a row is the time since somebody wrote in it.** A window reload or an account switch only restarts the processes, but set every row to "just now", moved it to the top and brought hidden rows back.
- **Sleeping tabs are woken sooner after a memory shortage.** The wait between two tries grew to 10 minutes, although the shortage was long over; it now ends at 2 minutes.
- **Stopping a turn from the phone also spares a subagent that a skill or a message has just started.** After such a call only a command whose whole text matches is ended.
- **Usage Limits: rows that looked wrong are clear now.** With two Codex logins each row names its own, instead of "Codex" twice. A Business plan reads "Biz", not "Busin". An exhausted account reads "full" with the time until it is back, which a long name no longer cuts off. A limit without a value shows "–" and its tooltip says why; a session limit is left out while the weekly one is full.
- **The active account's usage no longer stands still in a Remote-SSH window.** Such a window cannot read the keychain, so the active login was not polled at all and kept its last percentages for hours, while the other accounts were up to date. It is now read with the login claude-switch keeps for that account, which is never renewed there. In a narrow row the age of an old reading now shows instead of the word "active", which the green dot says too.
- **Project names from Turkish tab names are spelled right.** "ARAÇLARI" became "araçlari" in the project filter; it is "araçları" now.

## 2.66.0
- **The calm reload acts earlier and no longer waits forever.** In a window where some session always works it never found a calm moment, and the Claude Code tabs turned grey at 8.3 GB, below the 8.5 GB of the notice. `dailyReloadMemoryGB` is now 5 by default (was 7) and the notice comes from 6.5 GB. After 2 hours over the limit the window reloads with one session still working, whose command is cut off; keyboard and mouse must be idle all the same. The notice's button now reloads at once and says that working sessions are cut off.
- **For work on the extension itself: a new build can start in an open window.** Until now every new build needed a window reload or a restart of the extension host, and both end the Claude Code sessions of the window. VS Code now starts a small loader that runs the rest from `dist/runtime.js`. With the user setting `claudeSessionMonitor.dev.runtimeDir`, an open window takes over a build that `npm run stage` put into that folder while nothing is under way, and goes back to the build before when the new one does not get through its first refresh. The setting is empty by default, and without it nothing is looked for or swapped.
- **An answer of the remote relay is read only up to its size limit, also when it is compressed.**

## 2.65.1
- **Stopping a turn from the phone no longer risks a subagent's command.** The transcript of a subagent names a command only seconds after it started, so the bridge could take a subagent's shell for the turn's own. While a subagent was active in the last hour, only a command whose whole text matches is ended now; in doubt nothing is, and the turn stops when the command ends.
- **It also recognises more of the turn's own commands.** A line that a hook under `~/.claude` put in front of a command, and `rtk` before a program, no longer hide it.
- **A stop is confirmed also while a subagent works in the background.** The session stays busy then, and the phone read that the turn had not stopped although it had.

## 2.65.0
- **A turn can be stopped from the phone, and the session stays open.** The new remote command `interrupt` ends the running turn of a Claude session; its process lives on and answers your next message. With a message in it, the turn is cut and the message goes in at once, which needs `send` in `remote.allowedCommands` too. A command that is running in the foreground is ended, once the session took the stop; commands in the background and subagents keep running. It needs `crossSessionInbound: "accept"` in Claude Code and the new `hook.py` (run `scripts/install.sh` again).

## 2.64.1
- **Grey Claude Code tabs come back also when VS Code wrote no crash report.** The automatic reload watched only VS Code's own crash dumps. When its crash handler process is gone, no dump is written for any crash, and the tabs stayed grey until a reload by hand. It now reads macOS's crash reports as well, takes only a renderer of this VS Code, and counts the two reports of one crash once.

## 2.64.0
- **A message from the phone can carry pictures.** A remote `send` may name up to 4 uploaded JPEG or PNG files. The bridge fetches them, checks each against the hash the phone signed, saves them privately and ends the message with their paths, which Claude opens. If one is missing or changed, nothing is delivered and the phone gets the reason.
- **The remote bridge comes back when you move to another computer.** VS Code keeps the bridge token on the computer in front of you, for its Remote-SSH windows too, so after a move no window had it and the bridge stayed off without a word. The new setting `remote.tokenCommand` names a program that prints the token, for example your password manager's; it runs only where no token was ever stored.
- **A full disk no longer swallows remote commands.** When a command could not be recorded, it and all that came with it went unanswered; each is now answered with the reason.
- **An account switch, a usage poll and a token renewal that overlap no longer mix up two logins.** A switch stops with a message when the login in use belongs to an account it does not expect, and finishes a switch that was left half done. A late answer about the previous login is dropped, and a switch that worked is no longer reported as "did not complete".
- **A usage reset that got no answer is asked for again, not a second time.** Its request is remembered for up to a day, across reloads and in every window, so the next click repeats it and cannot count as another reset.
- **Two smaller fixes.** Extra Codex logins keep working after the Codex executable is changed, and a session title with an unusual character no longer stops the other notifications.
- **The inside is split into separate modules.** Sessions, limits, Codex, remote and the other parts no longer share one large file. Settings, commands and what you see stay the same.

## 2.63.6
- **The calm reload gives the memory of the Claude Code tabs back.** VS Code shows the tab in front again right after a reload, often in the old process, which then keeps its memory: 653 MB before and 642 MB a minute after in a measurement with ten heavy pages. A text tab now stands in front for about half a minute, the old process ends, and the Claude Code tabs load into a new one (89 MB for the first page). The text tab says what happens and closes by itself, unless you wrote into it.
- **The window that holds the memory reloads first.** Windows were compared by their running sessions, but a tab keeps its page, and its memory, after its session ended, so a window with few of them could reload in place of the one that mattered. Now every tab shown since the window started counts.
- **A remote window no longer loses sight of the memory.** While it was hidden, the value could arrive just after the 15 seconds a check waits, every minute for hours, and was thrown away. It now counts at the next check.

## 2.63.5
- **Codex takes far less of the processor.** Each window asked Codex every 5 seconds whether its hooks are still trusted, and Codex read all its hooks and plugins again each time: about 2 seconds of processor time per question, in every window. It is now asked every 5 minutes, and at once when you press refresh.

## 2.63.4
- **Lighter on the Mac.** Each window read the whole process table every 3 seconds; now every 8 (`resourceSampleMs`). System tools are called by full path, so a call no longer starts a failed process for every folder on PATH, and the branch and change count sent to the phone is read every 2 minutes instead of every 30 seconds.

## 2.63.3
- **A window restart no longer reopens a tab whose work moved to a new one.** The wake-up of limit-stopped tabs took it for a session still waiting at its limit, so tabs that were already closed came back.

## 2.63.2
- **A session whose work went on in a new tab stays "moved to a new tab".** A message from another session or a timer that reached the old tab stopped at the same limit and put it back under Limited, and after a window reload it was listed as interrupted or working. It is listed by its own state again once it answers, you write in it, or its work is taken back.

## 2.63.1
- **A limited session whose work already went on in a new tab is no longer listed under Limited.** It is under In background as "moved to a new tab", without the red dot or a limit alert. If it stops at a limit again later, it is back under Limited.

## 2.63.0
- **Every linked Mac has its place in the list.** With macpair linking more than two Macs, the strip counts and filters the sessions of each, and one that is away hides nobody else's. With two Macs nothing changes.
- **Two Macs that a router calls the same keep separate logins.** Remote-SSH windows of both store their logins in the same place; a Mac with a pinned name now keeps them under that name.

## 2.62.3
- **The active account's name is always readable in Usage Limits.** A long state ("active · exhausted · now", with the age of an old reading) took the whole room and left the name none. The name now comes first and the state is cut instead; hover over it for the full text.
- **A Remote-SSH window reads the active account's usage again.** Such a window could not read the keychain, so the active login kept its last reading (3 hours old in one case, still at 100%). It now takes the login from `~/.claude/.credentials.json`, where Claude Code keeps it over SSH, when that login names the active account.

## 2.62.2
- **The answer to the reload button fits on one line.** Pressed while sessions work, the message was cut before it said that the window will reload.

## 2.62.1
- **The calm reload reads the memory of the Claude Code tabs on a heavily loaded computer too.** The reading gave up after 5 seconds; at a load of about 170 it takes longer than that, and a check without a value never reloads. It now has 12 seconds. A check that finds no value also no longer restarts the 30 minutes a window waits for one with more tabs.

## 2.62.0
- **One notice before the Claude Code tabs turn grey.** The calm reload may find no calm moment in a busy window. With `claudeSessionMonitor.dailyReload` on, the window that would reload first now says once per start that the tabs hold 8.5 GB or more (or `dailyReloadMemoryGB`, when that is higher). Its **Reload window** button reloads right away when none of the window's sessions works, else at the first check, one a minute, that finds none working. The text is Turkish with `closingStatusMarkers` on.

## 2.61.0
- **The calm reload also watches the memory of the Claude Code tabs.** One process draws the Claude Code tabs of all windows, and once it holds too much they turn grey. With `claudeSessionMonitor.dailyReload` on, a window is now also due when that process holds `dailyReloadMemoryGB` (7 GB by default, 0 for no limit), before its hours are up. Everything the reload waits for stays the same. The limit counts from 4 hours after the window's last start or reload, the window with more loaded Claude Code tabs goes first for 30 minutes, and a Remote-SSH window uses the value a local window measured. The log and the notification say whether the hours or the memory called for the reload; five minutes after a start the log also gets the first value read.

## 2.60.6
- **Costs use the newest models' own list price.** Opus 5.6, Fable 5.2 and Sonnet 5.5 and later were counted at the price of an older model of their family, so their sessions looked more expensive than they are.

## 2.60.5
- **The orange computer name marks the Mac this window runs on.** It marked the other Mac, so a Remote-SSH window on a second Mac showed the first one in orange and the first one's own window showed the second.

## 2.60.4
- **Sessions no longer come and go in the other Mac's list or on the phone while two VS Code windows are open.** After a window reload a session has no process until its tab is shown, and only the window with that tab knew it was still open. Every window writes the list for the other Mac and for the phone in turn, so such sessions disappeared with one write and returned with the next. Each window now records these sessions in its health file (`~/.claude/session-monitor/health/`), and every window counts the tabs of all open windows in the list it hands over. The list inside each window is unchanged. It holds once every open window runs this version.

## 2.60.3
- **Waiting sessions resume in a remote window that was left in front.** The extension host of a Remote-SSH window cannot read the keyboard of the computer in front of you, so such a window counted as in use for as long as it had the focus, and every session waiting for its tab stayed cut (53 of 62 minutes in one night). With `continuityChannel` on, the continuity daemon now writes that keyboard's idle time into `requests.json`. A reading of at least a minute, at most 45 s old, counts as nobody at the window. Local windows and the other automations are unchanged.
- **Ten tab wakes per 5 minutes on a computer with 48 GB of memory or more,** 3 elsewhere as before. The holds for memory pressure and refused wakes still apply.

## 2.60.2
- **A computer reached over Remote-SSH reports to the remote bridge under its own name.** Its window used the `remote.host` of the computer in front of you, so both computers wrote one session list in turn and a session disappeared from the phone whenever the other one reported. The name now comes from `~/.claude/state/fleet-chat/host` on that computer, else its OS host name.

## 2.60.1
- **A session cut in the middle of its work is no longer listed as Your turn.** A window reload ends the process of every Claude Code tab, and each session with an open tab then moved to Your turn, also those that were running a tool. Opened, such a session asked for nothing, went on by itself and moved to Working. Its row now reads `interrupted`. With `continuityChannel` on, it is listed under In background while the continuity daemon is bringing it back, and returns to Your turn if the daemon gives up. A finished turn, a 🟡 line and a question that was open at the reload stay in Your turn.
- **A late ⏳ row the continuity daemon follows is listed under In background too,** with its `watched · next HH:MM` label.
- **A reopened session shows its real state.** The notes Claude Code writes when it reopens a session (a background task that ended meanwhile, "No response requested.") counted as a new turn or a final answer, so the row went to Working while nothing ran, or lost its closing marker. An auto-compact in the middle of a turn no longer shows the session under Your turn for a moment.

## 2.60.0
- **Codex rows name their account too.** With two or more accounts known, Claude and Codex together, a Codex session shows the ChatGPT account it runs on, with the full email in the tooltip. Codex records which user created a session and resumes it only on that account, so the name stays right when another login becomes active, also for two logins of one ChatGPT workspace. The names come from the Codex logins on the computer (`~/.codex`, `~/.codex-*` and `codexExtraHomes`). A session without that record shows none: a conversation imported from Claude Code, for example, has not run on any ChatGPT account.

## 2.59.0
- **Every Claude row names the account it runs on.** With two or more accounts known, the list shows each session's account next to its computer, under the same short name as on the account cards, and the full email in the tooltip. It is read from what claude-switch recorded for the session, else from the session's own transcript (Claude Code 2.1.346 or later), not from the login that is active now: after a switch, sessions keep running on the account they began on. A session whose account is unknown shows none.

## 2.58.0
- **The list shows who works on what, and on which computer.** With macpair linking two Macs, the sessions of the other Mac join the list with their state, closing marker, model and age. Every row names its computer, and a filter strip shows one Mac or both. A click on a session of the other Mac offers to switch to its window; it cannot be stopped or resumed from here. When the link is down the panel says since when, instead of showing old rows. Without macpair nothing changes.
- **A session is listed under its tab name.** A tab renamed with `/rename` kept Claude's own title in the list, or "session 1a2b3c4d" when it had none. The row now shows the tab name; Claude's title and the last prompt are in the tooltip.
- **The project comes from the tab name when it states one.** For a name like "WEBSHOP s2 - checkout" the project was guessed from the files the session touched, which could name another project. The name now decides, and a project without a rule in `claudeSessionMonitor.projects` gets its own filter.

## 2.57.1
- **A remote window whose Claude Code tabs turned grey reloads too.** VS Code draws the Claude Code tabs of all its windows in one process, so when that process crashes the tabs of every window go grey. A Remote-SSH window looked for the crash report on the computer it is connected to, where there is none, and stayed grey while the local windows came back. It now reads the reports of the computer that shows the window (macOS).

## 2.57.0
- **Finished tabs can close by themselves.** With `continuityChannel` on, the continuity daemon can ask a window to close the tab of a session that is done. The tab goes only while you are away from the window; the tab a group is showing, a session that is not idle and a title several tabs share are left alone. The conversation stays in the session list and opens again with a click. The heartbeat now also holds when you last looked at each Claude Code tab, so the daemon can leave tabs with an unread answer open.

## 2.56.9
- **A click on a session that runs in another window can bring it here.** The panel lists the sessions of every window on the computer, and in a Remote-SSH window also those open on that computer's own screen, but a click on one of those only said it "has no open tab or terminal in this window". For an idle session, or one that waits for your answer, the message now offers **Open Here**: the process in the other window is ended first, and the conversation continues in a tab of this window once that process is gone, so two processes never write to one session. An open question closes with the old process; ask Claude to repeat it. The tab left in the other window can be closed. A session that is in the middle of a turn is not moved.
- **A closed session opens with the click.** A session no process runs opens in a Claude Code tab right away when it was started in this window's folder. For other folders, and for Codex sessions, the message stays as it was.
- **Resume in Terminal is no longer offered for a Claude session that still runs elsewhere.** It started a second process on the same session.

## 2.56.8
- **On a second Mac the usage of every account comes from that Mac's own logins.** claude-switch keeps them in `vault-own/` there (its `config.json` says `"stores": "both"` or `"role": "second"`), but the extension went on reading `vault/`, so an account added on that Mac showed no usage. It now reads the folder claude-switch uses, and saves no login into it: claude-switch captures them itself.

## 2.56.7
- **Claude logins stay on their own computer when you work in a remote window.** VS Code keeps an extension's secrets on the computer you sit at, so a Remote-SSH window on a second Mac read and saved Claude logins in the same place as the local windows, and with claude-switch installed each Mac could write the other's login into its own vault. Refresh tokens rotate, so the first Mac to refresh a shared login signed the other one out. A remote window now keeps its logins under keys of the computer it runs on. Local windows keep theirs, so nobody has to log in again; a remote Mac without claude-switch needs one login per inactive account.
- **A stored login another computer left behind is not used.** Every login the extension stores is marked. With claude-switch installed, a login that has no mark and is not in claude-switch's vault on this computer is neither saved to that vault, nor refreshed, nor switched to; the vault's own entry replaces it.

## 2.56.6
- **In a remote window nothing takes the focus or reloads the window while you type in it.** The keyboard idle time was read on the computer the extension runs on. In a Remote-SSH window that is the remote one, where nobody types, so the continuity channel and the tab wake could show a tab, the daily reload could reload the window and a resume sweep could start without asking while you were typing. A remote window now counts as in use while it has the focus or VS Code reports recent activity in it, and as idle from the moment both end; right after it starts it counts as just used. Focus counts on its own because VS Code does not report typing inside a Claude Code tab as activity. A remote window left in front with nobody at it therefore waits until it loses the focus. Local windows are unchanged, and the restart guard still opens its tab as before.

## 2.56.5
- **A session stopped by the weekly limit or by one model's own limit shows as Limited.** The monitor knew only the 5-hour error, so "You've hit your weekly limit" and "You've hit your Fable limit" left the session under Your turn. The row now names the limit that stopped it ("weekly limit", "Fable limit") and its reset with the time left; a model family that does not exist yet is named the same way.
- **A reset with a date is read as that day.** "resets Dec 23 at 7am" was read as the next 7am; the date now counts, across the new year too, and a reset that has passed says so instead of moving to the next day.
- **The resume sweep after a 5-hour reset leaves those sessions alone.** The 5-hour reset does not lift a weekly or a model limit, so a prompt typed then would only fail again. Their rows carry no `autoResume` for the phone, and an `autoResume` command for one is refused with the limit that stopped it.

## 2.56.4
- **The resume sweep after a limit reset types only into sessions the limit stopped.** With `autoResumeAfterReset` on it also typed `resume` into every other open Claude session, finished ones and ones waiting for an answer included, and each spent a turn on it. A session that continued on its own before its turn in the sweep is skipped, and a 5-hour window at 99% with no limited session no longer schedules a sweep. **Resume All** is unchanged: started by hand, it still covers every open session.
- **A session stopped by the 5-hour limit shows as Limited again.** Claude Code now words the error "You've hit your 5-hour limit" where it said "session limit"; the monitor knew only the old wording, so no session was ever Limited and the sweep had no way to tell which ones to resume.
- **The sweep runs at the reset the session names.** A reset time was read against the current clock, so a minute after it passed it counted as tomorrow's and the sweep due 90 s after the reset was cancelled. A time without minutes ("resets 1pm") is read too.

## 2.56.3
- **A Codex Business Premium seat is named on its card.** Codex reports it as `self_serve_business_prolite`, which the Usage limits view printed as one raw word; the card now says "Business Premium" (a Standard seat still says "Team").
- **A Codex card no longer borrows a Claude plan label.** The cards of additional Codex accounts looked their label up in `planLabels` by email. Those emails name Claude accounts, so a login used for both showed the Claude plan on its Codex card. The card now shows the plan Codex itself reports.

## 2.56.2
- **A login whose weekly is full no longer shows or counts its session.** When the all-models weekly gauge reaches 100% the 5-hour session of that login cannot be used, so its row leaves the Session cell empty and the "all" row averages Session only over the logins that can still work. Before, an exhausted login such as one at 14% session and 100% weekly pulled the pooled Session figure down.

## 2.56.1
- **Works rows are as compact as the account table.** Each plan is one 19 px row like a collapsed account card: chevron, plan title, sessions on it (green while one works), running agents and a 34 px bar with the percent done; a click or Enter opens the row for its stories, percent done and left, sessions and agents, the session chips and the next open story, and the open rows are remembered. An "all" row sums the plans. The headline and the note paragraph are gone; the note is the column header's tooltip.

## 2.56.0
- **A Works tab shows the big jobs the live sessions are on.** The Usage limits view's bottom tab bar gets **Works** when a workspace or session folder lies inside a tree with a `docs/workspace/plans` folder (the feature-plan layout). It lists one entry per plan that a live session works on: the plan title, stories done over the stories that count (`19/22`), a bar with the percent done and left, how many sessions are on it and how many of them are working, how many of their subagents run, a chip per session (a click opens that session) and the next open story. A session works on the plan its tool calls named most often; the plan names are kept apart from the 40 newest tool calls, so a lead session that has not opened its plan lately keeps it, and a tool call naming more than three plans counts as a survey and names none. Agents are unfinished subagents whose log changed in the last 30 minutes. Plans are re-read only when their file changes; the tab is rebuilt every 10 s.

## 2.55.0
- **The resume sweep types again instead of skipping every session.** VS Code (Electron) keeps the accessibility tree of its window contents off until an assistive app asks for it, so the focus read named no element whatever had the focus, and the sweep skipped each session with "the keyboard focus is on no element" (every typed attempt of the 2026-12-12 sweep). A read that names no element now asks the frontmost VS Code for its tree, waits up to 8 s for the Claude Code prompt input to show as focused, and withdraws the request when the attempt ends; a tree another assistive app turned on is left alone. A session skipped for a focus reason gets one more try after the rest of the queue and is counted once.
- **The 429 backoff grows.** The usage poll waited a fixed 60 s after every 429 (9108 of them in ten days). The wait now doubles on consecutive 429s, up to 5 min for the active login and 30 min for other accounts, never shorter than Retry-After, and resets on the next successful read; the streak is kept in the shared snapshot so every window follows it. A token rejected with 401/403 is retried after 30 min, 1 h, 2 h and then every 4 h instead of every 30 min, and at once when that account gets a different token.
- **Auto-resume runs once per reset.** While a sweep waited for its confirmation, every refresh re-armed the same reset 5 s ahead. A reset whose sweep started is no longer scheduled again; a window that has nothing to resume yet still retries.

## 2.54.0
- **A resume sweep no longer waits for a click when nobody is at the Mac.** The auto-resume after a limit reset, `resumeAll` from the phone and **Resume All** used to stop on the modal "about to type..." confirmation, so a sweep that fired while you were away waited until you came back. When the keyboard and mouse have been idle for 20 s (the rule tab waking and continuity already use) the sweep now starts without it and says so in a notification with a Stop button. Such a sweep types only while the input stays idle: once someone uses the keyboard or mouse it waits until they stop for 20 s. With recent input, or when the idle time cannot be read, the confirmation is asked as before, and every keystroke still checks that the Claude Code prompt input has the focus.

## 2.53.0
- **A session that went on as a new one is no longer listed as late.** An in-place relay ends a session with `/clear` and the same tab and process go on under a new session id. The tab still carried the old session's title, so the ended session came back as a Your turn row (titled "session <id>") with its ⏳ line, and was flagged late once its finish time passed. A session that ended with `/clear` now stays ended.
- **Late rows the continuity daemon follows read "watched".** With `claudeSessionMonitor.continuityChannel` on, a late ⏳ row that the daemon's `~/.claude/state/continuity/status.json` (`watch`, at most 120 s old) lists as followed shows a quiet `watched · next HH:MM` instead of the red `late · HH:MM`; one it gave up on reads `late · gave up`, and one it handed over is not flagged late. Without the file nothing changes.
- **One notification when a ⏳ session finishes.** The new setting `claudeSessionMonitor.notifyOnClosed` (off by default, needs `closingStatusMarkers`) sends one native notification when a session last seen with a ⏳ closing line ends a later turn with ✅ ("<title>: finished") or 🟡 ("<title>: waits for you"). Rows already closed when VS Code starts send nothing.

## 2.52.0
- **More than one Codex login in Usage Limits.** The new setting `claudeSessionMonitor.codexExtraHomes` takes CODEX_HOME folders logged in with `CODEX_HOME=<folder> codex login` (for example `~/.codex-work`). Each gets its own Codex card with that login's email, plan and 5-hour and weekly usage, read through its own `codex app-server` at most once a minute; once there is a second card the `~/.codex` card shows its email too. Only usage is read for these logins: their sessions are not listed. The setting is read from user settings only and only in a trusted workspace, and takes absolute or `~/` paths, so a workspace cannot start the app-server on a CODEX_HOME of its choosing.

## 2.50.1
- **A renamed session's row opens its tab again.** `relay title` and `/rename` give a session a custom title, and Claude Code labels the tab with it ("WEBSHOP s1 - checkout pro…"), while the row keeps showing Claude's own ai-title ("Webshop checkout refactor"). The monitor never read the transcript's `custom-title` record, so clicking such a row found no tab with a matching label. When the session's `claude` process had also ended, nothing else could reach the tab either, and the row showed "has no open tab or terminal in this window". The custom title is now the first label tried when matching tabs, and it also counts when deciding whether an ended session still has an open tab. The row's title does not change.

## 2.50.0
- **Skipped accounts sit at the bottom of the account list.** A Claude login whose skip box is ticked (claude-switch never switches to it) now comes after every other row, Codex included, instead of keeping its price and priority place at the top.
- **"login needed" follows claude-switch.** For an account claude-switch lists, the header now takes the login flag from claude-switch's panel, whose vault holds the login it switches to, rather than the extension's own registry flag, which could stay set for days after the account stopped needing a login. An account claude-switch blocks gets a red chip with the reason instead (for example "billing blocked" when its usage API refuses the organization for a past-due payment).

## 2.49.0
- **Grey Claude Code tabs come back on their own.** VS Code runs all of a window's Claude Code tabs in one renderer process (they share a webview origin), and each tab keeps its page while hidden. With twenty-odd long sessions that process fills V8's 4 GB pointer-compression cage and aborts: four crash reports between 2026-12-03 and 2026-12-05 show `v8-oom CALL_AND_RETRY_LAST`, 75 to 79 pages in one heap and the Claude Code webview on the stack. Chromium then paints every one of those tabs plain grey, and nothing brought them back short of restarting VS Code: **Developer: Reload Webviews** only posts new content into the dead frame. With the new setting `claudeSessionMonitor.crashReload` (on by default), the monitor looks into VS Code's Crashpad folders every 10 s. A new report of a renderer of the running VS Code build (not a DumpWithoutCrashing report, and not a child process such as a postgres started from a terminal) while the window has a Claude Code tab gives a notification with a **Not now** button, which asks again after 10 minutes; 20 s later, once no tab wake or resume sweep runs (at most a minute's wait), the window reloads. The sessions kept running behind the grey tabs until then; the reload stops them, their tabs come back as they are shown, and Claude Code continues an interrupted step (`claudeCode.continueAfterReload`). Reports already there when the window starts are not acted on. Within 10 minutes of an automatic reload by any window, a crash asks with a **Reload Window** button instead, so a tab that crashes as it loads cannot make the window reload in a loop. Each step is logged with a `crash reload:` prefix in `~/.claude/session-monitor/csm-debug.log`. In an Extension Development Host it is off unless `claudeSessionMonitor.dev.enableFeatures` lists `crashReload`.

## 2.48.0
- **Sessions hosted by the Cockpit panel get one row each.** When the Cockpit panel's state file exists (`~/.claude/state/cockpit/sessions.json`, or `sessions.json` in `$COCKPIT_STATE_DIR` when that is an absolute path), the monitor reads it on its refresh, again only after the file changed, and only while the process that wrote it still runs. A Claude session listed there keeps its Claude row, now marked as hosted by Cockpit (its tooltip says `host: cockpit`), and shows although it runs through the Agent SDK; the file adds what the hooks do not report: a question open in the panel shows as waiting for you, and a session whose CLI the panel put to sleep or that ended shows as `hibernated` or `CLI ended` in Your turn instead of disappearing as ended. A listed session with no Claude row gets its own row from the file. Clicking such a row runs `cockpit focus <session id>` (`~/.claude/bin/cockpit` when it is executable, else `cockpit` on the PATH, at most 3 s), which shows the session's tab in the panel; when that fails, a short message says why. These rows never go through Claude Code tabs, terminals or keystrokes: typing sweeps, kill and Resume in Terminal skip them, and a message sent from the phone to such a session is refused (the panel is the way in). Without the file nothing changes, and no setting is added. Each read problem and each focus is logged with a `cockpit:` prefix in `~/.claude/session-monitor/csm-debug.log`.

## 2.47.1
- **"usage API rate-limited" shows only while that account's backoff runs.** The marker behind the note now keeps the end of its backoff (the 429's Retry-After, else the shared backoff the windows wait out), and once that end has passed the Limit resets rows read it as absent. Before, the note stayed on an account until that account was read successfully again, which for a login that is not active could take hours after the 429 ended. A new backoff for the account sets the marker again, and a successful reading from this or another window still clears it.

## 2.47.0
- **A long-open window can reload itself at a calm moment.** A window that keeps many Claude Code tabs open grows: after 17 hours one held 10 GB in its renderer and extension host, against 3 GB fresh. With the new setting `claudeSessionMonitor.dailyReload` on (off by default), the monitor runs **Developer: Reload Window** once the window's extension host has run `claudeSessionMonitor.dailyReloadAfterHours` (default 20). A reload stops every Claude Code session in the window, because each session's process runs inside the extension host; each comes back when its tab is shown. So the reload waits until none of this window's sessions has had work in flight for 2 minutes: a running turn, or background agents that outlive it (read from the busy status Claude Code keeps in `~/.claude/sessions`, with the panel's working group as the fallback for a session without one; when the monitor cannot tell which sessions are this window's, every session counts), no tab wake or resume sweep runs, and keyboard and mouse have been idle `claudeSessionMonitor.dailyReloadIdleMinutes` (default 5); when the idle time cannot be read it never reloads. The check runs every minute. When it is due, a notification says "Agent Session Monitor will reload this window in 20 s" with a **Not now** button, which waits an hour; after the 20 s the conditions are checked again and the window reloads only if they still hold. A reload that does not happen is tried again an hour later. The three settings are user settings only. Each step is logged with a `daily reload:` prefix in `~/.claude/session-monitor/csm-debug.log`, a decision only when it changes. In an Extension Development Host it is off unless `claudeSessionMonitor.dev.enableFeatures` lists `dailyReload`.

## 2.46.0
- **The restart guard can work without a tab.** With the new setting `claudeSessionMonitor.restartGuardStyle` set to `hidden` (the default `tab` keeps the guard tab as before), the monitor opens no **Claude restart guard** tab and keeps a debug session of that name running instead. Its debug adapter lives in the extension host, answers every request and runs nothing. While any debug session runs, VS Code vetoes stopping the extension host ("A debug session is still running that would terminate.") and asks **Please confirm restart of extensions.**, as it does for the tab; checked in a separate VS Code 1.148 instance: with the hidden session a Restart Extension Host was vetoed and the host was still running 10 s later; without it the host restarted. The session starts with the debug toolbar, the debug status bar colour and the Run and Debug view suppressed. Four things stay visible: the Run and Debug icon shows a `1` badge, the Run and Debug view shows its debugging panes, empty, in place of its start page, the status bar gets VS Code's small debug item once a session has started (`debug.showInStatusBar` set to `never` hides it), and F5 does not start a debug run while it runs (**Run > Start Debugging** in the menu bar still does). When you confirm a restart with **Restart Anyway**, VS Code reports "Debug adapter process has terminated unexpectedly (Extension host shut down)" once, and the guard starts again with the new extension host. Starting a debug session in an untrusted workspace asks for trust, so there the guard keeps the tab until the workspace is trusted and then switches. A switch between the styles arms the new one before it drops the old one: the session starts before the tab closes, and the tab opens before the session stops. When a window starts with `hidden`, the session starts at once and a guard tab the window restored is closed; a guard tab closed while `hidden` is in use stays closed. A session someone else stops starts again; when it cannot start, or ends within 5 s of starting 3 times in a row, the guard uses the tab until the next change of either setting or the next window start. `claudeSessionMonitor.restartGuard` stays the on/off switch: off closes the tab and stops the session. Each step is logged with a `restart guard:` prefix in `~/.claude/session-monitor/csm-debug.log`.

## 2.45.1
- **Breaking for the remote bridge: a command runs only with the paired device's signature.** The phone signs each command with an Ed25519 key that stays on it, and the bridge runs it only when that signature verifies against the key pinned for the device on this machine, was made within 5 minutes of this machine's clock and was not used before. Unsigned commands are answered `command not signed`. The dialog that confirms a new device shows its key's fingerprint, and **Allow** pins the key; a device allowed earlier is asked about once a signed command of it arrives. Remote commands stay off by default.
- **Refreshes no longer hold the extension host while they read transcripts.** Session collection reads hook records and transcripts asynchronously, and one refresh runs at a time.
- **A login is filed under an account only after Anthropic confirms it is that account's.** Before the extension saves the Claude Code login under the account `~/.claude.json` names, or hands a saved login to claude-switch, it asks Anthropic's profile endpoint whose login it is. When the answer names another account, nothing is saved, moved or handed over, that account's saved login stays where it was, and the debug log says which account the login belongs to; the panel does not show "login needed" for it, and the extension never refreshes such a login as the wrong account. Before, a switch that left the keychain and `~/.claude.json` on different accounts for over 30 s could save one account's login under the other, and both accounts then needed a new browser login. When the endpoint cannot answer, the login is not saved yet and is asked about again a minute later (five for claude-switch). An expired saved login is handed to claude-switch only after it has been refreshed.

## 2.45.0
- **An "all" row closes the account table.** Under the last login it shows how many Claude logins can take work now (`8/11 ready`), their summed monthly plan price, and for every column (Session, Weekly, Fable, …) the share of the whole pool already used. Each login weighs by its plan price, so a $200 login counts eight times a $25 seat; when any plan price is unknown every login counts equally. Codex and skipped logins stay out, and a column averages only the logins that report that gauge.

## 2.44.0
- **A phone's new session opens as a Claude Code tab.** A remote `newSession` in this window's workspace folder now opens a Claude Code editor tab with the first message in its input and presses Enter there, instead of starting `claude` in a background terminal; the answer still names the new session id (`new session <id> started in <folder> in a Claude Code tab`). Other folders, or a first message while this window is not focused, still use the terminal, and the log line says why.
- **The first message is sent, not left in the input.** claude drops an Enter that arrives while its startup hooks still run, so a first message written 2 s after the session start could sit unsent in the prompt. Enter is now pressed again every 2 s, for up to 20 s, until the transcript shows the message, in the terminal and in the tab.

## 2.43.3
- **Sessions stay listed after Developer: Reload Window.** A reload ends every Claude Code tab's process, and Claude Code starts it again only when the tab is shown, so each session's status record said `ended` and the list hid it until its tab was opened by hand. A session whose Claude Code tab is still open in the window now shows as your turn, without a process until the tab is shown; clicking its row opens the tab, which starts it.

## 2.43.2
- **The project strip always shows `other`.** The chip for sessions no project pattern matches appeared only while at least one such session existed, so with every open session tagged it was missing while a named project with no sessions still showed `0`. It now shows with its count, `0` included, like the named projects.

## 2.43.1
- **A click opens a session that runs behind a process wrapper.** With `claudeCode.claudeProcessWrapper` set (for example `prompt-split`), each tab's `claude` process is a child of the wrapper, not of the extension host, so no session counted as this window's own: a click fell back to the tab label, and a session without an AI title (its row reads "session 1a2b3c4d") ended in "has no open tab or terminal in this window" although its tab was open. Tab waking after a restart missed the same sessions. A session now counts as this window's when the extension host is its parent or sits at most three wrapper processes above it.

## 2.43.0
- **Usage Limits shows the quota engine's level.** Under the claude-switch lines a new line reads `~/.claude/state/quota-engine/state.json` (written by `~/.claude/bin/quota_engine.py` every 15 minutes): the level (tight -1, normal 0, spare +1, plenty +2), how many times today's pace the account pool carries for 7 days without a stop, and what the level does (main model Opus, effort as set, effort +1, effort +1 with Fable on). Spare and plenty read green, tight orange; the line hides when the file is missing or over an hour old, the same age the engine's consumers accept.

## 2.42.0
- **Sessions are tagged and filtered by project.** A new setting, `claudeSessionMonitor.projects`, lists projects with case-insensitive patterns. Each session gets the first project whose pattern matches its cwd, else its title (when it names one project), else the paths and commands of its last 40 tool calls (most hits wins), else its last prompt. The row shows the tag in its project color where the folder name was, and a strip under the provider filter ("All projects · getfund 12 · glossgo 9 · other 6") shows one project at a time. With no rules set, nothing changes.

## 2.41.1
- **An offline Mac is said so in Usage Limits.** When claude-switch logged a network failure in the last 15 minutes and no usage reading arrived after it, the block at the top shows a yellow line, "offline: usage API unreachable (last try HH:MM) · last reading N min ago". Before, a Refresh click during an outage changed nothing visible and the stale "N m ago" ages read as a broken button. The line goes away with the first reading after the failure.

## 2.41.0
- **Usage Limits reads as one dense table, priced and sorted by plan.** Each login is a single 19 px row (25-30 accounts fit without scrolling) under a column header: a price tag ($200 Max, $125 Team Premium, $25 Team Standard, colour by tier, full plan in its tooltip), rank and name, status, then aligned Session / Weekly / scoped-weekly columns with a mini bar each and the skip box. Rows run from the costliest plan down, then by claude-switch priority; the active login is tinted and ready logins show a green chip.
- **Team seats are told apart.** The plan tier now reads `oauthAccount.seatTier` ("team_tier_1" premium, "team_standard"), from the claude-switch vault for every login, so a never-active account gets its price too; a bare "team" from the keychain no longer overwrites a known seat tier.

## 2.40.1
- **A click reaches the session's tab, whatever the tab is called.** A session that never gets an AI title (common when its first prompt is a single word) keeps that first prompt as its Claude Code tab label while its row shows the newest prompt, so a click could end in "has no open tab or terminal in this window" although the tab was open, and several such tabs can share one label. When this window's Claude Code runs the session, the click now asks Claude Code to show it by its id, which finds the right tab. Sessions that run elsewhere keep the lookup by tab label and terminal.

## 2.40.0
- **One switch for every tab automation.** The new setting `claudeSessionMonitor.tabAutomation` (on by default) is checked right before every tab the monitor shows, moves or types into: limit-stopped tab wakes, continuity requests, the resume and command sweeps, auto-resume after a limit reset and remote typing. Each of them still needs its own setting as well. Turning the switch or a feature's own setting off cancels the work in progress, such as a wake, a tab restore or a sweep, and turning tab waking back on starts it without a restart.
- **Tab wakes go easy on memory.** A woken tab starts its `claude` process, so wakes (continuity requests included) wait while macOS reports memory pressure and are limited to 3 per 5 minutes per window. After a refused wake the next try waits 30 s, doubling up to 10 minutes.
- **The automations check Claude Code first.** They rely on Claude Code's `claude-vscode.editor.open` and `claude-vscode.focus` commands and on its tabs being `claudeVSCodePanel` panels. When one of these is missing, the automations stay off and the Sessions view shows a notice. A Claude Code version newer than the one they were checked against is only logged.
- **Typing into a Claude Code tab is more careful.** The typing sweep and remote typing show the tab by its position, wait up to a second for it to become the active tab and then check where the focus is. Claude Code's focus command runs only while that Claude Code panel is the active editor, no text editor is active and no other Claude Code panel is visible, so it opens no other tab and inserts nothing into the prompt. Each attempt is logged with the way it went.
- **A structured debug log and an error registry.** `~/.claude/session-monitor/csm-debug.log` now holds one JSON object per line with the time, process id, window, extension version, feature, level and message. Several windows write to it safely, and it rotates at 20,000 lines keeping three older files, about a week or more of history. Each distinct error keeps its first stack and a running count across windows in `~/.claude/session-monitor/health/errors.json`; a file that cannot be read, or one written by a newer version, is left as it is.
- **Each window reports its health.** Every 30 seconds each window rewrites a small file, `~/.claude/session-monitor/health/<window>.json`, with its version, each feature's status (ok, error or disabled), how long its recent refreshes took and whether the restart guard is armed. The files of windows that have been gone for a day are removed, checked at most once an hour.
- **Observer mode in an Extension Development Host.** In a development host the monitor only reads and shows: both panels list the sessions, usage and accounts the other windows saved, and every feature that acts on that shared state, such as the remote bridge, account rotation, auto-resume and tab wakes, stays off. `claudeSessionMonitor.dev.enableFeatures` turns chosen features back on there for a live test; every other window ignores it.

## 2.39.0
- **Steadier next to Claude Code.** The monitor shares the extension host with every Claude Code tab, so it now does less work there: the file watchers react only to session transcripts and hook records (not to the monitor's own log and state files or to subagent transcripts), automatic refreshes start at least 1 s apart, the Codex poll refreshes only when its data changed, and the token scan starts 60 s after the window opens, reads at most 4 MB per pass and skips lines without usage data. One failing step no longer stops the others: each refresh and activation step runs on its own, and each distinct error is logged once with a count in `~/.claude/session-monitor/csm-debug.log`.
- **Tabs are shown directly.** Opening a session's tab shows it by its index and focuses its group by its place on screen, instead of stepping through every tab before it; each restored Claude Code tab that is shown starts its `claude` process, so stepping through 15 tabs used to start 15 processes at once.
- **Typing goes only where it should.** The typing sweep types only into the one tab that strictly matches a session in this window and skips sessions without exactly one match, without a prompt. The remote typing fallback types in chunks of at most 200 characters and checks before every chunk and before Return that the Claude Code prompt input still has the focus.
- **Wake and guard leave the focus where you put it.** The wake restore records the tab Claude Code really shows and does not move tabs or focus while you are active in the window; the restart guard puts your previous tab back only while it still covers it and focuses groups by their place on screen.
- **Safer writes.** The Claude settings file is replaced atomically, keeping its mode and symlink; a remote account switch goes through claude-switch when it is installed (and the monitor's own auto-rotation stays off then), otherwise it holds a lock and writes from fresh reads; `statusline.sh` writes its files through a temporary file and rename.

## 2.38.3
- **A row click that finds no tab records why it found no terminal either.** The row-click debug record `~/.claude/session-monitor/tabs-debug.json` now carries `terminalLookup`: the session's pid (`null` when its hook record has none), its process chain (the pid and its ancestors), this window's terminals with their process ids, and how the lookup matched (`match` for a terminal whose pid is in that chain, `registry` for the terminal this window started or resumed the session in, `null` for neither). A click that still answers "has no open tab or terminal in this window" now shows whether the window's terminal list lacks the session's terminal or the pid match misses it.

## 2.38.2
- **A closed restart guard tab comes back, so a restart of extensions is not left unguarded.** A guard tab you closed stayed closed until the window started again, and the protection went with it. On 2026-11-20 at 02:52 a **Developer: Restart Extension Host** went through without the confirmation because the window had no guard tab: it stopped every Claude session in the window, and each Claude Code tab that had been open showed "Claude Code stopped responding in this tab" when it was next selected, until Claude Code reopened its conversation in a new tab (18 tabs in the next half hour). With `claudeSessionMonitor.restartGuard` on, a guard tab that is closed now opens again the next time the window is not focused, or right away when the window is not focused already, so it never moves a tab or the focus while you work in the window. Turning the setting off still closes it and keeps it closed. Each close is logged as `restart guard: tab closed` in `~/.claude/session-monitor/csm-debug.log`.

## 2.38.1
- **A session that runs in a terminal goes to Your turn when its turn ends, and a click on its row shows that terminal.** A remote new session runs `claude` in a VS Code terminal, not in a Claude Code tab. The CLI sends an `idle_prompt` notification 60 s after every finished turn and the hook recorded every notification as waiting, so a finished terminal session sat under Waiting for you while finished Claude Code tabs went to Your turn. `scripts/hook.py` now records `idle_prompt` as idle; a permission prompt still waits. A click searched only editor tabs, so a terminal session always got "has no open tab in this window". When no tab matches, the click now shows the session's terminal (the one whose shell pid is the session's process or an ancestor of it, else the terminal this window opened or resumed it in), and the prompt appears only when neither exists. Run `bash scripts/install.sh` again to update the installed hook.

## 2.38.0
- **The continuity daemon can have a window show its dormant Claude Code tabs.** After a window restart only some Claude Code tabs start their `claude` process again; the rest stay dormant until the tab is shown, so nothing can continue their work, and `wakeDeadTabs` only shows the ones that stopped on a usage limit. With the new setting `claudeSessionMonitor.continuityChannel` turned on (it is off by default and independent of `wakeDeadTabs`) the monitor serves the requests the `continuity` daemon writes to `~/.claude/state/continuity/requests.json`. Every 10 s it reads the ones addressed to this window (`storage` is the window's workspace-storage directory; `v` 1, action `open`, a session UUID, a title, not expired, not answered yet) into its own in-memory queue, separate from the limit-stopped tabs and never stored in workspace state, and answers them in the daemon's order: a session whose process already runs is `opened` (`already live`); a request whose Claude Code tab is gone is `no-tab` and nothing is opened, because the monitor never creates a tab and never calls `claude-vscode.editor.open` for a request; an untitled session (tab label `Claude Code`) is `no-tab` (`untitled`) unless exactly one tab carries that label. Otherwise it makes the session's existing tab, the Claude Code tab whose label equals the request's title, the active tab of its group (the focus command of the group's place on screen, `viewColumn`, checked to have made it the active group, plus `workbench.action.openEditorAtIndex` with the tab's index, so tabs before it are never shown), waits up to 20 s for the process and puts the group's former tab and the former active group back, unless you changed the active tab or group in the meantime or are typing in the window. The first step comes 60 s after the window starts, like the limit-stopped wakes; then one tab per step, at least 10 s apart, only while the window is unfocused or input has been idle for 20 s (checked again right before the tab is shown) and not under critical memory pressure, at most two tries per request (`no-process`, then `failed`); several tabs with that label are tried one per try in tab order (`ambiguous title`). A request goes first: no limit-stopped tab is woken while one is served or waits, and the two never show tabs at the same time. The window writes a heartbeat to `~/.claude/state/continuity/ext/<key>.json` (`key` = the first 16 hex characters of the SHA-256 of the storage directory) every 15 s and right after each answer: the storage directory, extension version, extension host pid, the gate that would hold the next show back (`ok`, `user-active`, `memory`) and the newest 50 results, kept across a window reload. Each answer and each gate change is logged with a `continuity:` prefix in `~/.claude/session-monitor/csm-debug.log`. Nothing is typed or sent into a session. With the setting off nothing is read or written; without the daemon nothing is shown.

## 2.37.0
- **VS Code asks before a restart of extensions stops every Claude session.** Each Claude Code session's `claude` process runs as a child of the extension host, so one **Restart Extensions** stops all of them: on 2026-11-18 two such restarts, applying a Claude Code extension update, ended about 20 sessions at once. With the new setting `claudeSessionMonitor.restartGuard` turned on (it is off by default) the monitor keeps a small **Claude restart guard** tab open in the first editor group: a static page (no scripts) for a file `Restart stops Claude sessions.claudeguard` in the extension's global storage. While a custom text editor is open, VS Code vetoes stopping the extension host and asks **Please confirm restart of extensions.**; **Restart Anyway** still restarts, Cancel keeps every session running. Extension updates still install and take effect at the next window reload; window reloads themselves are not guarded. VS Code loads such an editor only once its tab is shown (a tab opened in the background, or restored by a window reload and not shown since, does not veto; checked in separate VS Code 1.146 and 1.147 instances), so when the window starts the guard tab is shown once without taking focus, and as soon as it is ready the tab that was active in its group comes back in one most-recently-used step. The monitor never walks the group's tabs to get there: that would show every Claude Code tab in between for a moment. A guard tab you close stays closed until the window starts again; **Agent Sessions: Open Claude restart guard** opens it again, and turning the setting off closes it. Each open and close is logged with a `restart guard:` prefix in `~/.claude/session-monitor/csm-debug.log`.

## 2.36.0
- **A session started from the phone without a first message is listed.** The monitor read every `.json` file in `~/.claude/session-monitor` as a hook record, `statusline-last-raw.json` too: `statusline.sh` rewrites it on every status line render with that session's id, but it has no state, time or process id. Only terminal sessions draw a status line, so after a remote `newSession` without text (a `claude` in a background terminal) that payload replaced the session's start record, the row had no activity time and the age filter dropped it: the phone waited 20 s and said the session did not show up. A file now counts as a record only when its name is `<session_id>.json`, the name `scripts/hook.py` gives it. Terminal sessions whose status line was drawn last also get their hook state back (a permission prompt no longer reads as the transcript's state).
- **A session this window started stays listed until its first prompt.** A record without a transcript counted as a leftover after 10 minutes, so a new session still waiting for its first message left the list while its `claude` kept running. A session this window started or resumed in a terminal is now exempt from that rule and from the one-minute start hold while the terminal's process runs; it shows as Your turn (`waitReason` `idle`, titled `session <first 8 characters of its id>`) until its first prompt, and leaves the list once its process ends.

## 2.35.0
- **Answer an AskUserQuestion from the phone.** `scripts/answer_hook.py` now has an answer mode. Registered for `PermissionRequest` with the matcher `AskUserQuestion` and a 610 s timeout, it runs next to the question dialog of a Claude Code panel (or Agent SDK) session: it writes `~/.claude/session-monitor/answers/<session>.waiting.json` (0600, folder 0700) with the questions, its process id and a deadline 10 minutes out, and checks about once a second for an answer from the remote bridge. Whichever answer comes first applies: the phone's makes the hook allow the call with the answers filled in, which closes the dialog; the dialog's makes the hook leave as soon as the transcript shows it. It also leaves silently at the deadline, on a signal, or when a newer question took the marker. A terminal (`cli`) session, any other tool or event, or an `off` file in that answers folder never waits. Its `PreToolUse` registration stays log only.
- **The remote bridge passes those answers on.** A row whose question waits for the phone carries `answerable: {deadline}` (epoch seconds) while the hook runs and the transcript still shows the question open; other rows send null. The new `answer { sessionId, toolUseId?, answers }` command checks every question text and answer against the waiting marker (an option label, labels joined with `, ` for a multi-select question, or a free text of at most 500 characters without line breaks; question texts and labels may come as the Agent Fleet chat shows them, with `[email]`-style placeholders and cut to 500 and 120 characters, and are mapped back to the ones asked) and writes `<session>.answer.json` (0600, atomic) for the hook. The phone gets `Cevap iletildi`, or a Turkish reason: `Mac'te cevaplandı`, `Süre doldu; soruyu Mac'te cevapla`, a question left unanswered, an answer too long or one for a question that is not waiting.

## 2.34.0
- **The remote snapshot says why a session waits.** Waiting and Your turn rows carry `waitReason`: `question` while Claude's newest tool call is an AskUserQuestion that has no answer yet, `permission` while the newest hook event is a permission prompt notification, `idle` otherwise; every other row sends null. The monitor's hook stored the notification type from a field Claude Code does not send (`type` instead of `notification_type`), so it was always empty; it now reads both. Copy `scripts/hook.py` to `~/.claude/session-monitor/hook.py` again to pick that up.
- **Branch, changes and pull request per session in the remote snapshot.** Each row carries `git`: the branch and the number of changed files of the session's folder (`git status`, at most every 30 s per folder) and, for a branch other than main, master or develop, its pull request with its state (open, merged, closed) and a checks summary (pass, fail, pending) from `gh pr view`, at most every 3 minutes per branch and 10 `gh` calls a minute. The lookups run in the background, one process at a time, and only while the remote bridge is on. Outside a repository `git` is null; without `gh` or a pull request `pr` is null.
- **Auto-resume per limited session.** Limited rows carry `autoResume: {enabled, at}`: whether the auto-resume sweep resumes the session once its limit resets, and when the sweep is scheduled. The new remote command `autoResume { sessionId, enabled }` switches one limited Claude session in or out of that sweep, also while `autoResumeAfterReset` is off (the sweep then resumes only the sessions switched on). The choice is shared by every VS Code window and ends once the session is no longer limited. After `autoResume`, like after `newSession`, the next snapshot goes out before the command's result.
- **AskUserQuestion hook, log only.** `scripts/answer_hook.py` (not installed by `scripts/install.sh`) can be registered for `PreToolUse` and `PermissionRequest` with the matcher `AskUserQuestion`. It appends one line per call to `~/.claude/session-monitor/answer-hook.log` (0600): the event, session, tool use id, permission mode, entrypoint, the number of questions and a short hash of their text, never the text. It prints nothing and always exits 0, so the question dialog is unchanged.

## 2.33.0
- **⏳ sessions that only wait on a background job get their own In background group.** With `closingStatusMarkers` on, every session whose turn had ended sat under Your turn, the ⏳ ones too: sessions that only wait on a background job, a CI run, a deploy or an agent and wake up by themselves. With about 20 sessions in parallel the panel read `Your turn 20` while only a handful needed you. A Your turn session whose closing line starts with ⏳ now sits in an **In background** group right after Your turn, soonest finish first. The finish time comes from the line (`bitiş ~06:15`, also `bitis`, `finish` or `due`, with or without `~`), taken as the first such clock time at or after the final reply (`~00:30` written at 23:50 is the next day), and shows on the row (`bitiş 06:15`) and in its tooltip (`finish: ~06:15`). Five minutes past that time, or after 90 minutes idle when the line names no time, the row is overdue: it goes back to Your turn with a red ring on the ⏳ and a red `late` on the row, and its tooltip says `past its finish time (~06:15); may be stuck`. A ⏳ line that also carries a 🟡 stays in Your turn. Rows are re-checked on every panel refresh. Everything that counts Your turn now counts only Your turn rows: the status bar, the idle RAM advisory, **Needs-You Only** and **Focus Next Needs-You**; the status bar tooltip gains an `in background: N` line. With `notifyOnDone` on, the your-turn notification comes when a ⏳ row turns overdue, not when it moves to In background. The remote snapshot still sends these rows as `yourTurn` and marks them with a new optional `background: { dueTs }` field, so relays and apps that do not know it keep working. With `closingStatusMarkers` off nothing changes.

## 2.32.0
- **Limit burn is the Burn tab of the Usage limits view, and the bottom tabs are easier to see.** The separate Limit burn view is gone: its ranking (the 5m / 15m / 1h / 5h picker, the headline, one entry per session with its rate, its share of the limit and what drives it, a click or Enter to open the session) is now the **Burn** tab in the tab bar at the bottom of the Usage limits view, right after **Accounts**, whenever Claude is enabled, so the tab bar is there without claude-switch too. The chosen burn window is still remembered and the ranking still refreshes every 5 seconds. The tabs were quiet pills that read like plain text; they are now equal-width boxed buttons across the bottom of the view, the selected one filled in the button color, with the Resets and Activity counts in badges.

## 2.31.0
- **Usage Limits sections are tabs at the bottom of the view.** With claude-switch installed the view stacked two collapsed rows above the account cards (`▸ Activity (n)` and `▸ Limit resets (n)`), on top of cards that collapse themselves, so the resets and the activity were easy to miss and opening either one pushed the cards down. A tab bar pinned to the bottom of the view now switches between **Accounts** (the account cards, as before), **Resets N** (every account's limit resets with their Use buttons, the list the section showed when opened) and **Activity N** (claude-switch's last 8 meaningful events). The claude-switch status lines stay at the top on every tab, the tabs use the Sessions view's filter pill style, and the chosen tab is remembered per workspace. Resets is there whenever claude-switch is installed and Claude is enabled, Activity while the claude-switch panel is fresh; without claude-switch the view shows only the cards and no tab bar.

## 2.30.1
- **Limit resets stay visible: they come with the usage polls and survive a reload.** After two reloads on 2026-11-11 the start-up listing of 2.30.0 got HTTP 429 for all seven accounts, so the open section showed rate-limited notes and no resets at all: the usage endpoint's per-token limit covers the plain `/api/oauth/usage` call and its `?cedar_ember=1&skip_spend=1` variant alike, so a separate listing only added load to the same limiter, and nothing was kept between reloads. The separate listing is gone (its start-up run, the 30-minute background listing, the listing when the section opens and its own backoff). With claude-switch and the Claude Code CLI installed, the usage polls the extension already makes for every account (the active login and the others) ask for the reset block too, under the CLI's `User-Agent`, at no extra call; the gauges are read exactly as before, and for everyone else the poll stays the plain request it always was. Each account's last reading is saved in `~/.claude/session-monitor/resets-<accountUuid>.json` (0600), validated like a fresh response when read, loaded at activation and picked up from other windows within 30 s, so the section shows the last known resets right after a reload. The rows always come from that reading: once it is older than 10 minutes for the active login or 20 minutes for another account, the account line says when it was taken (`as of 14:05`), and while the account's latest usage poll is rate-limited or its token is rejected the rows stay and the short note is added. An account without any reading yet says `waiting for the next usage reading`. Opening the section makes no call; Refresh still runs the usage refresh, whose polls bring the resets. After a reset is used, the reply's count is applied and saved at once, then the usage refresh runs as before.

## 2.30.0
- **Limit resets: every Claude account's gift resets in the Usage Limits panel, each usable with one click.** Anthropic gives Claude accounts one-off limit resets (Fable, full, weekly or 5-hour) that expire on a use-by date; with several accounts nothing showed which account holds which, or let you spend one at a moment you choose. With claude-switch installed (nothing of this runs without it), a **Limit resets** section sits under the claude-switch block, collapsed to one line, `▸ Limit resets (N)` with N the resets left across all accounts, until you open it; open or closed is remembered per workspace. Open, it lists every account the cards list, in card order: its name, `at limit` while the account is at a limit, a note when its last listing failed, and one line per kind with the count and the first use-by date (`Fable reset · 3   first expires 9 Mar 2027`, `use by …` for a single one), a hover text saying what it refills, and a **Use** button, or the reason it cannot be used now (for example `needs a limit hit first`). A reset already spent elsewhere (`resets_left` 0) is not counted and has no row. The list comes from the read-only `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` with each account's own token (the keychain for the active login, the claude-switch vault for the others; never refreshed here) and the installed Claude Code CLI's `User-Agent`, the only one the server lists resets for; without the Claude Code CLI the section says so and calls nothing. An account is listed when its listing is 30 minutes old, when the section is opened and it is over 5 minutes old, on a usage refresh and after a claim, one account at a time and 1 s apart; a 429 waits for its `Retry-After` (300 s without one, an hour at most), a rejected token an hour, a network or server error 300 s. A reset is spent only after the click and a modal confirm (`Use a Fable reset on <email>?`, with what it refills, how many are left and the use-by date): the extension then sends `POST https://api.anthropic.com/api/organizations/<organization>/reset_rate_limits` for the grant the server names next for that kind (else the first usable one), with a request id that is reused when the previous try on that grant got no clear answer, so a retry never spends two. On success the status bar says `<reset> used on <email> · <n> left`, the account is listed again and the usage refresh runs so the gauges and claude-switch see the refilled limits; any other answer (already used, not at a limit, cooling down, not eligible) is shown as a message. Every listing and claim is logged with a `resets:` prefix in `~/.claude/session-monitor/csm-debug.log`, without tokens.

## 2.29.0
- **Wake limit-stopped tabs after a restart (opt-in).** A restored Claude Code tab gets its `claude` process only once it is shown. After VS Code restarted, the sessions in background tabs that had stopped on a usage limit had no process, so the paths that resume running sessions (claude-switch's nudge, the resume sweep) could not reach them until each tab was opened by hand. With the new setting `claudeSessionMonitor.wakeDeadTabs` (default off, user settings only) the monitor remembers which sessions had a tab in each window; a session leaves that list after it has been gone for two checks and at least a minute, so the exit of every process at shutdown never empties it, while a tab you close drops out. When the window starts again, every remembered session that runs nowhere and whose last assistant entry is a 429 API error from the last 24 hours (entries written after it, such as a task notification, do not count) is woken: 60 s after the start and then every 30 s, one tab per step and at least 10 s apart, the monitor activates its tab through the Claude Code extension's `claude-vscode.editor.open` command, waits up to 20 s for its process, then makes every editor group's previous tab active again and focuses the previous group, unless you moved to another tab meanwhile. A step waits while you used the keyboard or mouse in the last 20 s (where the idle time cannot be read, while the VS Code window is focused), while macOS reports critical memory pressure, or while the Claude Code command is missing. A session is skipped once it runs, when its transcript no longer ends on such an error, when you close its tab, or after two failed wakes; two failed wakes in a row stop the sweep until the window starts again. The tabs still to wake are kept across another restart. Nothing is typed or sent into a session. **Agent Sessions: Wake limit-stopped tabs now** (in the Command Palette while the setting is on) runs the sweep at once without waiting for you to be idle. Each step is logged with a `wake:` prefix in `~/.claude/session-monitor/csm-debug.log`.

## 2.28.0
- **Limit burn: which session is using up the limit, live.** The token figure on a session row counted the main thread only and weighed every token the same, so a session whose subagents did the spending looked idle and nothing showed what filled a 5-hour window. On 2026-11-10 a fresh window went from 0 to 58% in five minutes: fourteen sessions resumed after an account switch and each wrote its whole context (350K to 920K tokens) back into the prompt cache. The new **Limit burn** view (between Sessions and Usage limits) ranks Claude sessions by what they spent in the last 5 minutes, 15 minutes, hour or 5 hours, refreshed every 5 seconds. Spend is read from the transcripts, **subagents included**, counted once per request, and priced at API list prices per model (input, output, 5-minute and 1-hour cache writes, cache reads). Each row shows its share of the burn, its current rate and the cause as tags: `subagents 78%`, `ctx 922K`, `cache writes 96%`. Once the account's own 5h gauge has moved 3 points the figures switch from dollars to percent of the 5-hour limit (`+18%/h`, `≈ 23%`) and the headline says when the window fills at the current rate; the measured rate is remembered per account. It is an estimate: Anthropic does not publish how subscription limits weigh tokens, so list prices are the proxy and the gauge is the scale. A click on a row opens the session. The share on a session row now comes from the same numbers. `npm run burn` prints the same ranking in a terminal (`--window 5m|15m|1h|5h`, `--once`, `--json`).

## 2.27.1
- **Usage Limits shows how old each reading is.** The collapsible account cards (the panel layout since 2.16.0) never showed the age of a reading, so a percentage the usage API had not refreshed for 15 minutes looked as current as one from 30 s ago. On 2026-11-09 the active login's `/api/oauth/usage` answered 429 for 10-60 minutes five times while its session gauge kept climbing (83% on the panel, 94% in reality). A reading older than 2 minutes on the active login, or 10 minutes on another account, now shows `~` before its percentages (header and bars) and its age (`12m ago`) in the header. The 429 note no longer carries a `retrying in 56s` countdown that froze between panel updates.

## 2.27.0
- **Skip a Claude account in claude-switch from the Usage Limits panel.** While the claude-switch panel is fresh, every account card claude-switch lists has a small `skip` checkbox at the end of its header line. Ticking it runs `claude-switch exclude <email>`: claude-switch never switches to that account (for example one that is unpaid this month), its header is dimmed with the chip `excluded`, and it has no `Use this account` button. Unticking runs `claude-switch include <email>` and the account is back to normal. The box keeps the click until `panel.json` reports it; when claude-switch refuses the change, or another claude-switch run of this window (a `use` or a refresh) is still going, nothing is queued: claude-switch's message is shown and the box returns to what `panel.json` says. An excluded account that is the active login reads `active · excluded` until claude-switch's next tick moves off it. The extension's own picks skip excluded accounts too: Rotate ▸, `Switch to Claude account with most headroom`, auto-rotate, a remote `best` switch and the ★ most-headroom marker. Needs a claude-switch with `exclude` / `include` and the `excluded` field in `panel.json`; an older one shows the box unticked and answers a tick with its error.

## 2.26.1
- **A claude-switch run is never interrupted.** `Use this account` and the Usage Limits refresh button no longer stop `claude-switch use` after 60 s or `claude-switch tick --fresh` after 90 s. A run may legitimately take minutes (a tick's own deadline is 240 s, `use` can wait on Claude Code's refresh locks or the network), and the SIGTERM could stop it before claude-switch saved its state and panel, while a rotated refresh token was in flight, or while a resume message was going out. Both now run in their own process group with their output in temporary files instead of pipes, so a Reload Window or an extension-host restart does not end them either. After 90 s the panel stops showing `Switching…` and says `Still switching to <email>: claude-switch use has been running for 90 s`; the panel follows `panel.json` meanwhile, and the result shows when the run ends. One claude-switch run at a time per window: a `Use this account` click or a refresh while one runs starts nothing and says which run is still going. A claude-switch that cannot be started is named with the reason (not found, not executable), and its output is shown without control characters.

## 2.26.0
- **Remote `newSession`: start a Claude session from the relay.** The snapshot now carries `allowedCwds`, the folders a new session may start in: workspace folders of VS Code windows that trust their workspace (seen in the last 7 days), plus the folders of sessions seen in the last 7 days that are one of those folders or lie inside one, newest first, at most 30, existing directories only. Every window records its trusted folders and the session folders it lists in shared extension state, so all windows offer and accept the same list; an untrusted window removes its folders. A `newSession { cwd, text? }` command runs only when `cwd` is exactly in that list, and its optional first message passes the `send` rules (4 KB, no control characters, no leading `!`, `/` or `#`); otherwise nothing is opened. It starts `claude --session-id <new id>` by its absolute path in a new terminal in that folder, in the background (no tab switch, no focus change), registered like a resumed session so a later `send`, `resume` or `kill` reaches it. The first message is written into that terminal only after the session's SessionStart hook record appears and the prompt has had 2 s to draw; a session that has not started after 35 s (for example one waiting on a trust question) gets its terminal closed and answers `did not start`. The answer names the new session id. `remote.acceptCommands: false` refuses it like every other command, and it expires after 2 minutes like the others. After a successful `newSession` the bridge sends the next snapshot at once, before the result, so the new session is listed by the time the phone reads `done`; a just-started session this window opened is shown at once instead of after the one-minute hold. Needs the monitor's `SessionStart` hook (installed by `scripts/install.sh`).

## 2.25.4
- **A Claude session that ends without a transcript leaves no record.** The short-lived `claude` processes the Claude Code extension starts per open tab when it re-reads the account (after an account switch) are not only `auth status` probes: most start like a full session, run the hooks and connect MCP servers, and end 10-50 seconds later without a prompt. `hook.py` now removes such a session's record at its SessionEnd instead of writing an ended row, so an account switch leaves nothing behind; the panel's one-minute hold from 2.25.2 covers them while they run. A tab closed before its first prompt is treated the same way. Run `bash scripts/install.sh` from a source checkout again to update the installed hook.

## 2.25.3
- **Probe detection holds up on a busy machine.** `hook.py` no longer lists every process to find the session's `claude`; it walks its own ancestors with one small `ps` call per hop, within 4 s at session start (the hook's own timeout is 5 s) and 2 s on other events. During an account switch the full listing took longer than its 2 s limit, the `claude auth status` probe went unrecognized and was recorded after all. Run `bash scripts/install.sh` from a source checkout again to update the installed hook.

## 2.25.2
- **Short-lived Claude Code probes no longer show up as sessions.** When the Claude Code extension re-checks the signed-in account (for example after an account switch) it starts a short-lived `claude` process per open tab, mostly `claude auth status --json`; it runs the session hooks and exits within seconds without a prompt. `hook.py` now records nothing for the `auth status` probe, also when it ends, and the panel shows a just-started session without a transcript only after its process has run for a minute, so these rows no longer flash in the list. A new tab without a prompt yet appears after that minute. Run `bash scripts/install.sh` from a source checkout again to update the installed hook.

## 2.25.1
- **A rewritten transcript is not an active session.** When Claude Code starts (for example after the editor restarts its extensions) it rewrites metadata lines (`cost-state`, `last-prompt`, ...) in transcripts of sessions that ended days ago, which only moves the file's modification time. The panel took that time as the session's last activity, so up to 120 long-closed sessions came back as "your turn · 6m" with no open tab. Last activity now comes from the newest timestamped line or hook event; the file time counts only for a transcript that has no timestamped line yet.

## 2.25.0
- **A resumed session runs once.** Resume in Terminal and a remote `resume` remember the terminal they opened for a session in this VS Code window. While that terminal's process runs, Resume in Terminal shows it again instead of starting a second `claude --resume`, and a remote `resume` writes `resume` into it (`"resume" written into the open session "<title>"`). A closed or exited terminal is forgotten, and the next resume opens a new one.
- **Remote `send` and `kill` reach a resumed session that has no recorded process id.** When no terminal matches the session by process tree or name, `send` writes into the terminal this window resumed it in, under the same input rules (a line starting with `!` answers `not delivered via terminal: rejected input`). `kill` signals that terminal's process only when `ps` shows exactly `claude --resume <session id>` for it, and answers `sent SIGTERM to pid <pid>`. Until a newer hook event arrives, the session's row takes that process id (CPU / RAM, Kill) and shows "your turn" instead of "ended".
- **The hook records the process of a `claude` started from a terminal.** Besides the Claude Code extension's bundled binary, `hook.py` now takes the nearest ancestor whose executable is named `claude` (any path), or `node` running a script named `claude`; `claude-switch`, other `claude-*` names and the desktop app never match. Kill accepts such a process too. Run `bash scripts/install.sh` from a source checkout again to update the installed hook; it also restores a missing lifecycle hook such as `SessionStart`, which shows a terminal resume as "your turn" right away.

## 2.24.0
- **Remote `send` takes exactly one delivery path.** The text is written into the session's VS Code terminal when one is found. Otherwise, when this VS Code window is focused (VS Code is never brought to the front) and the session's tab is the window's one tab matching its title, that tab is made active and the text is typed into it, provided VS Code is still the frontmost app at the keystroke (checked in the same osascript run). Otherwise it goes to the session's inbox. The first path that applies ends the command, so nothing is typed after the inbox accepted a message: an inbox frame the session has not shown yet answers `delivered via inbox (pending in the session)`. A `send` for a session that is not in this Mac's list answers `session not found`, and the inbox is addressed by the session's pid and exact id.
- **Strict remote targets.** A remote command finds a terminal by its process tree, or by a name that matches the session title, and a tab by its label the same way: equal (case and spacing aside, 8+ characters), or the label Claude Code makes from a long title (titles over 25 characters show their first 24 + `…`, so `Getfund.space affiliate modeli` is `Getfund.space affiliate …`); a label ending in `...` matches a longer title starting with its 8+ character stem. A shorter title that merely starts like the label never matches, and when two tabs or terminals match, or another listed session's title matches the same label, nothing is written or typed. Clicking a row in the panel and the Resume All / Set Model / Set Effort sweeps keep the tolerant matching.
- **Rejected inputs.** Before text is written into a terminal or typed into a tab, line breaks become spaces; text with control characters, a leading `!`, `/` or `#`, or more than 2000 characters is refused with `rejected input`. The inbox still wraps the text as a cross-session message.
- **No prompts, expiry and a time limit for remote commands.** A remote `resume` of a running session with no terminal or tab in this window answers `no tab for this session in this window` instead of opening the "no open tab" prompt. A command older than 2 minutes answers `expired` without running, and one that runs past 60 s answers `timed out`. `resumeAll` still asks for confirmation on this Mac.
- **New settings** (user settings only, like `remote.url`): `remote.acceptCommands` (default on); off keeps uploading the snapshot but answers every command with `remote commands disabled on this Mac`. `remote.typeFallback` (default on); off never types into a tab.
- **Redacted uploads.** Session titles, last lines and closing lines sent to the relay have API keys and tokens (`sk-ant-`, `ghp_`, `xoxb-`, `AKIA`), private-key headers and 40+ character hex or mixed base64 runs replaced with `[redacted]`.
- **Relay hygiene.** Relay answers that redirect or exceed 256 KB are refused and at most 20 commands are taken per poll. Resume in Terminal and remote resume start `claude` by its absolute path (resolved once with `which claude`, then `~/.claude/local/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`); a remote resume of an exited session is refused when none is found. The process-tree and free-memory lookups no longer block the extension host.

## 2.23.5
- **Remote `resume` never duplicates a running session.** The terminal match now counts the session's own process (terminals started with `claude --resume` report that pid), and when a running session has no addressable terminal (the Claude Code extension's own tab) the word `resume` is typed into that tab instead of starting a second `claude --resume`. Only a session whose process has exited is reopened in the background.

## 2.23.4
- **Remote `resume` no longer opens duplicate terminals.** A session that is already open gets the word `resume` written into its own terminal (terminal API, no tab switch, no focus change). Only a session without a terminal is reopened with `claude --resume`, and that terminal is created in the background instead of being brought to the front. Three taps on the phone used to open three terminals and switch the panel each time.

## 2.23.3
- **Remote `send` no longer steals focus.** The text is written into the VS Code terminal that hosts the session through the terminal API (process-tree match first, unique tab label second), so the active tab and the keyboard focus stay where you are. The old jump-to-tab keystroke path remains the fallback when no terminal can be identified; the relay result says `delivered via terminal` or `delivered via typed`.

## 2.23.2
- **Remote bridge reports macOS free memory from `memory_pressure`** (its system-wide free percentage of total memory) instead of `os.freemem()`, which counts only the kernel's free pages; those stay near zero on a busy Mac, so the remote view showed RAM as 100 % used. If `memory_pressure` fails, free + inactive + speculative + purgeable pages from `vm_stat` are used, then `os.freemem()`; other platforms keep `os.freemem()`. The machine sample is now taken at most once per 15 s instead of on every panel refresh.

## 2.23.1
- **Effort label follows Claude Code.** Each row now shows the effort the session sends on its next request. A `CLAUDE_CODE_EFFORT_LEVEL` in the `env` block of the Claude Code user settings overrides every session's own `/effort` pick (`unset` and `auto` show as `auto`); without it the transcript's last effort wins, then `modelSettings.<model>.effortLevel`, then the top-level `effortLevel`. `maxEffortLevel` (per model, else top-level) caps the result. Before, an idle session kept showing its last turn's effort or the top-level `effortLevel`, so a settings change looked unapplied until the session's next turn.

## 2.23.0
- **Remote bridge (optional, off by default).** New settings `remote.url` and `remote.host` and commands **Agent Sessions: Set remote bridge token** (Secret Storage) and **Agent Sessions: Remote bridge status**. With a URL and a token set, the extension pushes a snapshot of the panel to `<url>/fleet/ingest` when it changes (at most every 10 s, heartbeat every 2 min) and long-polls `<url>/fleet/commands` for `resume`, `kill`, `resumeAll`, `switchAccount` and `send`, posting each result back. `send` delivers text into a running Claude Code session over its local `uds-messaging` socket. Network errors back off from 2 s to 60 s; without a URL nothing runs. `remote.url` and `remote.host` are user-level only (workspace values are ignored and restricted in untrusted workspaces), the URL must be https (http only for localhost), and the token is bound to the URL's origin. A remote `send` that the inbox does not confirm within 15 s is typed into that session's tab instead.

## 2.22.0
First Marketplace release since 2.6.0. In short, what 2.7.0 to 2.21.1 added, plus this release's changes:

- **Multiple Claude accounts (macOS).** Every Claude Code login is remembered (its tokens in VS Code Secret Storage), inactive accounts keep their tokens and usage fresh in the background, and you can switch with **Agent Sessions: Switch Claude account**, **Switch to Claude account with most headroom**, or from the Usage limits panel. `autoRotate` (off by default) switches automatically at `rotateAtPercent`.
- **Usage limits view.** One card per account with a bar per gauge, every gauge listed in the account header, the active account always marked (and named in the status bar once 2+ accounts are known), Team and Enterprise plan labels. Token totals and the per-model share are behind the new `showTokenStats` setting (off by default).
- **More accurate data.** Each session shows its own reasoning effort, a usage API 429 waits for the server's Retry-After instead of growing, usage snapshots record the account they belong to, empty hook records left behind by account switches are hidden, and files shared across VS Code windows are written through unique temp files.
- New setting `closingStatusMarkers` (default off). When on, a Your turn row whose final reply ends with a line starting with ✅, ⏳ or 🟡 shows that marker instead of the dot, and the tooltip gains a `closing:` line (the 2.20.0 behavior). When off, rows, tooltips and `npm run verify` show no closing status, so an ordinary reply that ends in "✅ All tests pass" no longer reads as done.
- The `claude-switch` integration (status block, priority and login-needed badges, `Use this account`, its shared file vault, `tick --fresh` on refresh) is active only when `~/.claude/bin/claude-switch` exists. Without it the extension never runs it, never reads or creates `~/.claude/state/claude-switch/`, refreshes inactive accounts' tokens itself, and the Usage limits view shows no claude-switch block, `no data` line or badges.

## 2.21.1
- The status bar no longer drops the active account's name every few seconds, and after a switch whose first usage fetch got a 429 it no longer shows the previous login's 5h gauge again: the resource sampler's redraws (every 3 s) now show the same account and usage as the panel instead of the last live poll.
- The active card shows the newer of its own live poll and a background fetch for that account. An account switched back to after its 5h reset showed `active · exhausted` at 100% from before the switch until its live poll got past the usage API's backoff, and the older live poll also overwrote the newer background result.
- `Use this account` can no longer stay on `Switching…` with every Use button disabled until a reload: when `claude-switch` cannot be started (E2BIG, ENOMEM) the error shows at once, and the host gives up a `claude-switch use` that has not exited within 90 s.
- A usage snapshot written by a 2.20.x or older window (no account tag) counts for the active account only when that account's own snapshot holds the same fetch. When another path (the 30 s registry reload, a usage fetch, a login capture, a switch) moved the active account first, the previous login's gauges could show as the new one's, and at startup the registry alone decided. The time of the last account change is now recorded wherever it changes.
- Shared files (`accounts.json`, the usage snapshots) are written through a temp file unique to each write instead of one fixed `.tmp`, and a window that follows a switch another window already recorded no longer rewrites `accounts.json`. With every window rewriting the registry within a tick of a switch, one window could truncate the temp file another was renaming, and a window reading the briefly empty file could save a registry with only the active account.
- The active card keeps claude-switch's login-needed state: `active · login needed` (red) instead of a plain `active`.
- Auto-resume after a reset schedules from the active account's own 5h gauge, not from the last live poll, which could be the previous login's.

## 2.21.0
- The active Claude account is always marked. Its Usage Limits card shows `active` with the green dot even when it is exhausted (`active · exhausted · 2h`) and never offers `Use this account`; with 2+ accounts the status bar names it with its 5h gauge (`ana 12%`, tooltip `Claude account: …`). The active login now follows `~/.claude.json` (a stat every tick, parsed on change) and claude-switch's `panel.json`, the fresher of the two winning. Before, only a successful usage fetch or a changed vault token moved it, so after a claude-switch switch (a token the extension had already vaulted, which the usage API answers with 429) the previous account stayed active until a manual refresh.
- The active card and the status bar only show usage fetched for that account: right after a switch they show the new account's last background fetch, not the previous login's gauges. The shared usage snapshot records the account it belongs to.
- `Use this account` turns into a disabled `Switching…` while `claude-switch use` runs (the other Use buttons are disabled meanwhile). When the command exits the active login is re-resolved and the panel re-rendered at once, with `Switched to <email>` or the CLI's error text in the panel. The debug log records `use: <email> <ms>ms (cli <ms>ms, …)` from click to re-render.
- The VSIX no longer ships the repo's `.claude/` folder.

## 2.20.2
- A usage API 429 now waits for the server's Retry-After (60 s when it sends none, at most 15 min) instead of doubling on every repeat. The endpoint throttles only the active account's token, which every running Claude CLI polls too, and the throttle is short, so the doubling left the active account's gauges showing "usage API rate-limited" for up to 15 minutes.

## 2.20.1
- The effort column shows each session's real reasoning effort, read from the `effort` field Claude Code stamps on every assistant turn, so a session switched to `max` (or running at a per-model `modelSettings` level) no longer shows the global `effortLevel` from `~/.claude/settings.json`. That setting remains the fallback for sessions with no reply yet. The meta strip shows effort only when every session agrees.

## 2.20.0
- Rows in the Your turn group show the session's closing status instead of the blue dot: ✅ done and safe to close, ⏳ waiting on a background job, 🟡 needs your decision. It is read from the last line of the final assistant message; rows without one keep the dot. The tooltip gains a `closing:` line.

## 2.19.0
- Phantom hook records are hidden and cleaned up: the burst of one-per-tab `SessionStart`/`SessionEnd` records an account switch leaves behind (no transcript, dead pid or past a 10 min grace) no longer shows as empty "your turn" rows.
- The Usage Limits refresh button also runs `claude-switch tick --fresh` (when the CLI is installed) so pressing it lets claude-switch decide on a switch.

## 2.18.0
- Every account header now lists all of its limits as plain text on the right (`Session 27% · Weekly 71% · Fable 100%`): session, weekly, then model-scoped weeklies, percentages from 90% in red. Below ~360 px of header width the labels shorten to `S · W · F`. Missing gauges are omitted; the status chip and expanded body are unchanged.

## 2.17.0
- New setting `claudeSessionMonitor.showTokenStats` (default off): the `Tokens, all logins` row and the `Models, 7d share` block at the bottom of Usage Limits are hidden unless enabled, and the per-model share is not computed while it is off. Takes effect without a reload.
- Compact layout for 8+ accounts: a collapsed account card is one 25 px line including its separator, the claude-switch block is tighter, and long names end in an ellipsis. Expanded cards keep the long thin 4 px bars.

## 2.16.0
- Usage Limits view simplified. The claude-switch block is now two lines (`claude-switch · <email> · #<rank> · auto|PAUSED`, then `next: ...`) plus a collapsed `Activity (n)` row that opens the last 8 meaningful events (switch, restore, login, error, rollback, pause/resume, offline, rate limit); state is remembered per workspace.
- Account cards are ordered by claude-switch priority (Codex last) and collapse to one header line: `#rank name`, a status chip (`active`, `ready`, `exhausted · time to reset`, `login needed`) and the worst gauge. The active account starts expanded, the rest collapsed; the choice is remembered per account.
- No accidental switching: clicking a name no longer switches and `Rotate` is gone while claude-switch data is fresh. An expanded non-active card has a `Use this account` link that runs `claude-switch use <email>`. Without fresh data the old behaviour is unchanged.
- Every account claude-switch knows is added to the extension registry (identity only, no token) so its gauges appear through the existing vault polling.

## 2.15.0
- Usage Limits view: a thin `claude-switch` block above the first account card, fed by `~/.claude/state/claude-switch/panel.json`. One status line (active account, priority rank, auto/PAUSED, breaker count, last switch with age), a `next:` hint line and up to 8 recent events as `HH:MM  text`. Shows `claude-switch: no data (...)` when the file is missing or older than 10 minutes. Account cards gain a `#n` priority badge and a `login needed (reason)` note. Re-read on every refresh and on a debounced (1 s) change of the state directory. No secrets are read or shown.

## 2.14.0
- The shared claude-switch vault is now a file vault: `~/.claude/state/claude-switch/vault/<accountUuid>.json` (directory 0700, files 0600, written via temp file + rename). The keychain vault caused macOS password prompts and had a 4 KB write limit; the extension no longer calls `security` for it.

## 2.13.0
- Passive-account tokens now come from the claude-switch keychain vault (service `claude-switch`); the extension no longer refreshes them itself when that vault has the account, and seeds it once per refresh token otherwise. Both tokens expired shows "waiting for claude-switch keeper".

## 2.12.0
- Back to the original card layout: one row per gauge with the long bar, percent and reset time; cards are tighter so eight accounts still fit.

## 2.11.1
- Grid bars back to the thin 2.10 style (4 px, plain fill, red only at 90%+); the rest of the 2.11.0 layout stays.

## 2.11.0

- Usage Limits grid redesign: name on its own line with plan and badges beneath, 6px bars with pressure colours, full-width active-row highlight with a green accent, narrow-panel header and column rules.
- Regression test runs the real webview script in a vm so a missing function can no longer ship unnoticed.

## 2.9.2

- Usage Limits: Team and Enterprise logins are labelled "Team" / "Enterprise" instead of "$100 Max". Their seats carry a Max-style `rateLimitTier`, so the plan now comes from `subscriptionType` for those plans.

## 2.10.1
- Fix: the Usage Limits grid never rendered (its render helpers were missing from the webview script), leaving the panel on "Waiting for usage-limit data".

## 2.10.0

### Changed

- Usage Limits: one account grid (Account, Session, Weekly, Fable) replaces per-account cards: bar, used % and reset countdown per cell, active row highlighted, notes for the active account below the grid, others in a warning tooltip.
- Removed the 2.9 expand/collapse rows and their stored state.

## 2.9.1

- Usage Limits: compact account rows show each window's reset countdown; gauges wrap to their own line on a narrow sidebar.

## 2.9.0

### Changed

- Usage Limits: non-active Claude accounts collapse to a two-line row (name, worst window %, one thin bar per window); click the row or its chevron to expand, state is kept per workspace. The active account stays a full card.

## 2.8.0

### Fixed

- Every `claude /login` is vaulted within seconds, independent of the usage API and its 429 backoff: a stat of `~/.claude.json` per tick, a fresh keychain read on change or every 60 s, stored once the same account + token pair holds for 3 s (30 s before a token is moved from another account's vault entry).
- Background token refresh separates a revoked grant from a transient failure: 429/5xx/network/`invalid_client` retry after 10 minutes; `invalid_grant` (unless another window already rotated the token) marks the account "token revoked — log in with Claude Code once" until its vault holds a newer token.
- Vault writes are awaited and a failed store is retried on the next tick; refresh failures log the HTTP status and a short token-free body snippet.

## 2.7.0

### Added

- Account rotation (macOS): every Claude login seen as the active one is vaulted in
  VS Code Secret Storage (full OAuth block + identity). Inactive accounts are kept
  alive by refreshing their tokens in the background (the active login is never
  refreshed, Claude Code owns it).
- Commands **Agent Sessions: Switch Claude account** and **Switch to Claude account
  with most headroom**; clicking an account name in the Usage limits panel switches
  to it, the account with the most headroom is marked with a star, and a "Rotate"
  button switches to it directly.
- Settings `autoRotate` (default off) and `rotateAtPercent` (default 90): switch
  automatically when the active account is nearly spent and another has 20+ points
  more headroom, at most once per 10 minutes.
- Only Claude Code's own login is switched (keychain `claudeAiOauth` and
  `~/.claude.json` `oauthAccount`); "Forget other accounts" also deletes the vaulted tokens.

## 2.6.0

### Changed

- The usage view is the main event: the Sessions view now asks for a third of the
  sidebar (`initialSize` 1 vs 3) and its rows are back to one line (dot · title with
  model and folder muted inline · tokens · age), so the live list stays short.
  VS Code remembers a sidebar you already resized, so drag the divider once if
  the old split sticks.
- Usage view: bars are back. Each window is one row (label · 4px monochrome bar ·
  used% · reset countdown); the bar is foreground at half opacity and turns red only
  from 90%, used% goes amber from 70%. Accounts are separated by a hairline rule
  instead of colored rules or rings.

## 2.5.0

### Changed

- Usage view: the 2.4.0 rings are gone after one day. They read badly under real
  VS Code themes (charts colors vary widely) and stacked three color systems on
  one card. Each account card now states one thing: the window that binds you
  (highest used%) as a large figure with its label and reset countdown, and the
  other windows as a single muted line beneath ("Session 2% · Fable 84%"). Color
  is pressure only: amber from 70%, red from 90%, plain text below that.

## 2.4.0

### Changed

- Usage view: every account card now carries an Apple Health style ring stack on
  the left, one ring per rate-limit window (outer = session, then weekly, then
  the per-model weekly window). Each ring keeps a fixed hue (session blue, weekly
  green, per-model purple) so the rings stay distinguishable, and turns red only
  once that window is at 90% or more. The text rows on the right keep the exact
  percentage (still green/yellow/red by pressure) and the reset countdown; a
  fourth window shows as a text row only. The hairline meters and the colored
  left rule are gone, the rings are the card's single accent.

## 2.3.0

### Changed

- Sessions view redesigned for calm: the eleven-column table is gone. Each session
  is two lines (state dot · title · age, then model · effort · folder with 5h tokens
  and share on the right) and the hairline share bar now runs the full row width.
  CPU and memory appear on a row only when they matter (CPU above the hog threshold,
  memory ≥ 1 GB); everything else stays in the tooltip. Ended and Unknown groups fold
  to a single line by default (state persists), so the long Codex tail no longer
  pushes the live sessions off screen. The filter pills and machine totals share
  one top strip.
- Usage view: provider badges, plan pills and the fetch age are replaced by a quiet
  "name · plan" header (age only shows once data is older than 10 minutes). Reset
  countdowns sit in their own column, the burn-rate line appears only when the
  window would fill before its own reset, and gauge labels drop the "(5h)/(7d)"
  parentheticals.

### Removed

- Usage view: the "Sessions (5h tokens)" section (it duplicated the token column
  of the session list) and the per-provider "7d · lifetime" token line. The
  5h/7d token total survives as one footer line; "Models (7d share)" stays, folded.

## 2.2.0

### Added

- Plan chip on every usage card ("$200 Max", "$100 Pro Lite"…). Derived from the
  Claude keychain `rateLimitTier` / Codex `planType`, overridable per account with
  the new `claudeSessionMonitor.planLabels` setting (keyed by email, `claude` or `codex`).

## 2.1.1

### Changed

- Usage cards: provider badge (CLD / CDX) and account name in the header, a
  2px hairline meter under every gauge (same geometry as the session table's
  token-share line), and a left rule colored by the card's worst gauge.

## 2.1.0

### Changed

- Usage view shows every Claude login and Codex at the same time, one compact
  card per account, instead of provider tabs and account pills. The segment bars
  were dropped so all accounts fit on screen; used% is colored by pressure.
- Sessions are always ordered by token spend (descending) inside each group;
  ties fall back to the most recent activity.

### Removed

- The account pin (clicking an account pill) — every account is visible now, so
  the panel always follows the active login for burn-rate and history.

## 2.0.0

### Added

- Codex as a first-class provider beside Claude Code. The extension uses the
  official local `codex app-server --stdio` interface for thread state, rate limits,
  and account usage rather than scraping Codex's state database.
- Provider-qualified session identities, provider badges, All / Claude / Codex
  filtering, and provider health messages in the existing Sessions and Usage views.
- A shared provider hook layer. Claude lifecycle records stay under
  `~/.claude/session-monitor/`; Codex lifecycle records use
  `~/.codex/session-monitor/`. The installer now merges both hook configurations
  with backups and asks users to review added or modified Codex hooks via `/hooks`.
- `Agent Sessions: Switch Provider`
  (`claudeSessionMonitor.toggleProvider`) and provider-aware
  `Agent Sessions: Resume Session in Terminal`
  (`claudeSessionMonitor.resumeSession`) commands.
- `claudeSessionMonitor.enableClaude`, `claudeSessionMonitor.enableCodex`,
  `claudeSessionMonitor.codexExecutable`, and
  `claudeSessionMonitor.codexPollSeconds` settings.

### Changed

- Product name is now **Agent Session Monitor: Claude + Codex**.
- Usage presentation is provider-aware. Claude keeps its measured transcript
  5h/session breakdown and Anthropic gauges; Codex shows only the official
  account/rate-limit data returned by its app-server.
- Claude bulk resume/model/effort sweeps remain explicitly Claude-only. Individual
  resume actions route through the selected session's provider.

### Security and compatibility

- Added or modified Codex hooks are not assumed trusted. Users must inspect and
  approve the expected local lifecycle command with `/hooks`; command strings are
  preserved, but bounded timeout migration can still require trust to be reviewed
  again.
- Hook state is written through unique, locked atomic files with private
  `0700`/`0600` permissions. The installer validates both provider configs before
  changing either one, refuses malformed JSON, quotes command paths, and atomically
  replaces valid settings while keeping a backup.
- Codex per-session token usage is left unavailable because the current official
  interface does not expose a trustworthy value. No estimate is presented as a
  measurement.
- The package name, publisher, Marketplace extension id, and all existing
  `claudeSessionMonitor.*` command/config/view ids are unchanged, so 1.x installs,
  settings, and keybindings upgrade in place.

## 1.10.2

- Added `shortTitle` to every command, so the view's "…" overflow menu shows compact labels ("Set Effort (All)…") instead of the full "Claude Sessions: Set Effort for All Sessions…" strings that got clipped at narrow menu widths. The Command Palette keeps the full prefixed titles.

## 1.10.1

- The v3 bucket-store wipe now also drops the stale byte offsets, so instead of every token total restarting from zero, the recent window (last 4MB per transcript) is re-counted with requestId dedup over the next few scan ticks (~7 minutes to fully rebuild on a busy machine). Verified against real data: rebuilt 5h total matches the independent deduped ground-truth recompute.

## 1.10.0

- **Fixed jump-to-session opening the transcript instead of the tab.** Two bugs compounded: tab labels can carry a literal newline (icon glyph stacked over the title), which the label normalizer didn't collapse before comparing; and the session title sometimes fell back to a machine-generated blob (`<task-notification>...`) that could never match any tab. Titles are now sanitized (whitespace-collapsed, `<...>` blobs rejected) through the whole `tx.title || hook.prompt || tx.lastPrompt` chain, the transcript's `ai-title` record is recovered from the head of very long transcripts (the tail-only read used to lose it), and matching now tries every cleaned title candidate, not just the one that won. When no tab still matches, you get a prompt (Open Transcript / Resume in Terminal / Copy ID) instead of the transcript opening silently.
- **New: "Set Model for All Sessions…" and "Set Effort for All Sessions…"** commands, reusing the Resume All sweep engine (same staggered timing, accessibility-error handling, and frontmost/active-tab safety checks) to type `/model <choice>` or `/effort <level>` into every open session. Effort also updates the global `effortLevel` in `~/.claude/settings.json` so it sticks for new sessions too. New `commandStaggerSeconds` setting (default 8s) controls the pace, separate from the (much slower) resume stagger.
- **Fixed token counts inflated ~2-3x.** Claude Code writes one API turn as multiple consecutive transcript lines (one per content block) and stamps the identical `usage` object on each; the scanner summed every line. Turns are now deduped by `requestId` (fallback `message.id`), with the dedup key persisted per file in `token-offsets.json` so it survives incremental scans. The bucket store version was bumped to v3 — old inflated buckets are wiped so 5H TOK / Tokens 5h·7d start honest instead of mixing old inflated data with correct new data.
- **Fixed CPU/MEM only measuring the top-level `claude` pid.** Each session spawns ~14 MCP-server children plus tool subprocesses (measured: 391MB shown vs 963MB real). One system-wide `ps -axo pid=,ppid=,pcpu=,rss=` snapshot per tick now feeds a ppid-tree walk (`subtreeTotals`) that sums each session's whole process subtree.
- **Cost estimate now bills cache-read tokens** (~10% of input price) — previously omitted entirely even though cache reads dominate token volume. Cache reads stay excluded from the headline 5H TOK number, which tracks what counts toward rate limits.

## 1.9.5

- Removed the "Usage over time" line chart. The gauges answer "where am I now", the burn-rate line under the 5h gauge answers "when do I run out" (it still works — the history series is kept and the projection is computed from it), and the chart answered neither well enough to earn its space. The panel is now: gauges + burn line + one token line + collapsible Sessions/Models.

## 1.9.4

- Compact gauges: each 5h/7d/per-model gauge is two lines now — the used % and the reset countdown sit on the label line, and the separate "% left" line (which just restated 100-used) is gone. The in-panel "Refresh usage" button was removed too; the ⟳ icon in the view title bar does the same job. Together with tighter spacing this cuts the always-visible part of the usage panel by roughly a third.

## 1.9.3

- Each session row shows its reasoning effort again, in a dedicated `eff` column next to the model (user preference; 1.7.3 had folded it into the header). The meta strip keeps the value for narrow panels where the column is hidden. Effort is still sourced from the global `effortLevel` setting — transcripts carry no per-session effort — so rows differ only after the setting changes between sessions.

## 1.9.2

- The usage panel now folds: "Usage over time", "Sessions (5h tokens)" and "Models (7d share)" are collapsible sections (click the header; state is remembered). Models starts collapsed, and a collapsed header shows its key figure inline (top session / top model). Token usage shrank to a single "Tokens · 5h X · 7d Y" line. Net effect: the panel fits in well under half the sidebar by default, and one click per section takes it down to headers only.

## 1.9.1

- Removed the 48h hourly token bar chart from the usage panel — it took vertical space without informing any decision (same reasoning as the 1.7.0 heatmap removal). The Last 5h / Last 7d totals stay.

## 1.9.0

- **The session list is a real table now.** The Sessions view moved from a native tree to a data grid: fixed column tracks (state · session · 5h tok · % · model · dir · age · cpu · mem), all numerics in the editor's monospace with tabular figures and right alignment — values update strictly in place, nothing dances. Each row's token cell carries a hairline bar showing that chat's share of the machine's 5h total (the top consumer's bar is highlighted), CPU hogs tint red, stalled workers get a warning ring on their state dot, and low-priority columns collapse first on narrow panels.
- Row interactions: click (or Enter) jumps to the session's tab; hover shows per-row actions (open transcript, kill process, remove ended). The needs-you Activity Bar badge and all title-bar buttons (Resume All, filters, Clear Ended) work as before.
- Removed: the figure-space padding workaround from 1.8.1 (superseded by real columns) and the tree-only right-click menu (replaced by in-row actions).

## 1.8.1

- Stable session rows: every number in a row (5h tokens, share %, age, CPU%, RAM) is now padded to a fixed width with figure spaces, and the fastest-changing segment (CPU/RAM) moved to the end of the row — values update in place instead of making the whole row jump around. The panel header's total-load numbers got the same treatment.

## 1.8.0

- **Multiple Claude accounts.** Switch Claude Code logins once and the panel remembers both accounts:
  - Clickable account pills at the top of the Usage limits view show each account (green dot = active login); click to flip the gauges, history chart, and burn-rate projection to that account.
  - The non-active account keeps refreshing in the background with its stored token (slower cadence, shared across windows); when that token expires, the pill shows ⚠ and the panel keeps last-known data with an honest note — its reset countdown still ticks.
  - Access tokens live in VS Code Secret Storage (your OS keychain), identity in `~/.claude/session-monitor/accounts.json`; per-account history/snapshots are kept separate. Disable via `claudeSessionMonitor.trackAllAccounts` (untrusted-workspace restricted); a new **Claude Sessions: Forget Other Accounts** command deletes stored tokens.
  - The terminal statusline now tags its history samples with the account uuid so charts stay correctly attributed after a login switch (re-run `scripts/install.sh` to pick up the updated `statusline.sh`).
- **Per-session token visibility.** Each session row now shows its 5h token spend and share of the machine total (`💸 2.1M (12%)` on the top consumer), and the Usage limits view gains a **Sessions (5h tokens)** breakdown with bars — so it is finally obvious which chat is eating the limit.
- **Finer usage gauges.** The 5h/7d bars went from 10 coarse blocks to 20 segments with fractional fill (single-percent resolution), and sub-10% values show one decimal.
- **Better usage chart.** Gridlines at 25/50/75%, a soft area fill under the 5h line, a data time-span label, and friendlier "updated Xm ago" ages.

## 1.7.4

- Tuned the row layout for narrow side panels, where long rows were cut off before the model was visible:
  - The per-row status word is dropped when it just restates the group header (every row under "Your turn" no longer repeats "your turn", every row under "Working" no longer repeats "working"). Informative statuses (`working (stalled?)`, `session limit`, `rate limited`, `API error`) are still shown.
  - The model is now first in the row description, so it survives a right-edge truncation: `resume · Opus 4.8 · 10m · glossgo-be · CPU 5% · 375MB`.
  - Session titles are truncated a bit shorter (24 chars) to leave room for the description; the full title stays in the tooltip.

## 1.7.3

- Refined the model/effort display added in 1.7.2:
  - Each row now shows only the **model** (which varies per session), formatted as e.g. `Opus 4.8` / `Haiku 4.5` / `Fable 5` instead of `Opus 4 8`.
  - The reasoning **effort** is a single global setting shared by every session, so it is now shown once in the view header (`total load: … · effort xhigh`) rather than repeated identically on every row. Both still appear in each row's tooltip.
  - Placeholder `<synthetic>` models are ignored: Claude Code stamps that on locally-injected lines (API-error notices, "out of credits"), so a row now keeps showing its last real model instead of `<synthetic>`.

## 1.7.2

- Added: each session row now shows the model and reasoning effort it is running, e.g. `your turn · Opus 4 8 · xhigh · 1m · glossgo-be`. The model is read per-session from the newest assistant line in that session's transcript (so a session on Fable and one on Opus are told apart), and the effort is the global `effortLevel` from `~/.claude/settings.json`. Both also appear in the row tooltip (`model:` / `effort:` lines). Sessions with no model line yet simply omit the badge.

## 1.7.1

- Fixed: the "Claude: usage high" notification repeated on every poll (roughly once a minute) instead of firing once. The dedup key depended on a gauge's reset timestamp, which drifts a few hundred ms each poll, so the guard never matched. Dedup is now keyed on the gauge alone and re-arms only after usage drops 5% below the threshold (hysteresis).
- Hardened: the auto-resume settings (`resumePrompt`, `resumeAutoType`, `autoResumeAfterReset`) are now restricted in untrusted workspaces, so opening an untrusted folder can no longer make the extension type text into your editor. `resumePrompt` newlines are collapsed so a value can never encode extra Return keystrokes, and an auto-type sweep now asks for one explicit confirmation before it types anything (so keystrokes never go to an unexpected window).
- Hardened: the session-monitor hook validates the session id before using it as a filename (rejects path separators and traversal). Dev toolchain (vitest, esbuild) updated to clear all `npm audit` advisories. The extension ships with zero runtime dependencies.

## 1.7.0

- Removed the 7d x 24h activity heatmap from the usage panel — it took a lot of vertical space for little day-to-day value. The per-hour token sparkline and model breakdown remain.

## 1.6.2

- Manual "Refresh usage" button (in the Usage limits panel + a refresh icon in its title bar). It bypasses the poll throttle and the 429 backoff, and drops the cached keychain token — so after you log out / switch Claude accounts, one click re-reads the credential and re-fetches the real 5h/7d/per-model percentages immediately.
- The button spins while fetching and reports honestly if you are signed out ("re-login, then refresh") or offline.

## 1.6.1

- Fixed: the 5h/7d gauges disappeared because every open VS Code window polled the usage API independently and the endpoint answered HTTP 429 permanently. Polling is now single-flight across ALL windows via a shared snapshot file; a 429 triggers an exponential backoff (Retry-After honored, 60s-15m) that every window respects.
- Gauges now render instantly on startup from the last known snapshot with an honest "updated Xs ago" age, and the panel says when the API is in backoff instead of pretending data is missing.
- Default `usagePollSeconds` raised 10 -> 30 (fleet-wide effective rate is what matters).

## 1.6.0

- Burn-rate ETA: predicts when the 5h window fills at the current pace; red warning + dotted projection on the sparkline when it would fill BEFORE the reset.
- Auto-resume after reset (`autoResumeAfterReset`, off by default): when sessions are limited, one staggered resume sweep fires ~90s after the window resets.
- Per-session token accounting: the top 5h consumer gets a token-hog badge in the tree; every session tooltip shows its 5h token usage.
- Model breakdown (7d share per model, e.g. Fable vs Opus vs Haiku) with a rough cost estimate for publicly priced models (excl. cache reads).
- Activity heatmap (7 days x 24 hours, local time) in the usage panel.
- "Focus Next Needs-You" command cycles through limited/waiting/your-turn sessions (default Cmd+Alt+N / Ctrl+Alt+N).
- Right-click quick actions on a session: Copy Session ID, Reveal Working Folder, Kill Process (SIGTERM, with confirm).
- Stuck detection is now CPU-aware: a silent transcript with real CPU load is "still computing", not stuck.
- Idle RAM advisory (`idleRamWarnMb`, default 2000): warns at most hourly when idle sessions hold significant memory.
- Fixed: the usage sparkline was defined but never rendered; it now draws (fed by the extension's own history samples).

## 1.5.0

- General review pass. New: usage-threshold warning (`usageWarnPercent`, default 85%) — toast + native notification once per gauge per reset window, covers per-model gauges too.
- Status bar now shows the 5h usage percent when it crosses 70%, and the tooltip lists all gauges.
- The "Usage over time" sparkline now also works without a terminal status line: the extension appends its own official-usage samples to the history (throttled to 1/min).
- Keychain token is cached for 5 minutes (was: a `security` subprocess per poll) and invalidated on 401/403.
- csm-debug.log is now rotated at 1MB (was: unbounded growth).
- token-offsets.json is pruned when transcripts fall out of the 7-day window (was: unbounded growth).
- `pollIntervalMs` changes now apply live without reloading the window.
- Fixed a leftover Turkish status string ("bilinmiyor" -> "unknown").

## 1.4.0

- Usage limits now refresh every 10 seconds (configurable via `usagePollSeconds`, min 5s) instead of every 90s.
- Per-model scoped limits (e.g. "Weekly · Fable") are now parsed from the new `limits[]` array of the Anthropic usage API and shown as extra gauges.
- Fixed a percent-scale bug where a utilization of 1.0 (= 1%) could render as 100% used.
- Session titles in the tree are truncated at 32 chars so the state / CPU / RAM description stays readable; full title remains in the tooltip.
- Fixed the missing Activity Bar icon: `media/icon.svg` was excluded from the package by `.vscodeignore`.
- Guarded against overlapping usage fetches.

## [1.3.1]

### Changed

- Ended (closed) sessions are now hidden by default. Closing a session's tab removes
  it from the list instead of parking it under an "Ended" group. Set
  `claudeSessionMonitor.showEnded` to `true` to bring the old behavior back.

## [1.3.0]

### Added

- Raised core + view branch coverage to ~86% (60 tests total) with targeted edge
  cases (stalled/ended/maxAge resolution, rate vs session limit, no-cwd tooltips,
  unknown-entrypoint, candidate dedup, token-scanner truncation / no-trailing-newline
  / per-call budget / boundary backfill, corrupt-state tolerance).
- A `vscode`-mocked integration test for `extension.ts`: `activate()` wires the tree,
  webview, status bar and all 11 commands, and refresh / openSession / deactivate run
  without throwing (isolated to a temp home, no real keychain / ps / network).
- Extracted `parsePsOutput` into `src/view.ts` with its own test.

## [1.2.0]

### Added

- Expanded test suite to 41 tests (~92% statement / ~97% function coverage on the
  core + view logic). Extracted the pure UI helpers into `src/view.ts`
  (`groupOf`, `normPct`, `normResetMs`, `fmtMb`, `labelsMatch`, `parsePsOutput`) with
  their own tests, and made the IO functions dependency-injectable for testing.

### Fixed (from a second adversarial review)

- `scanTokenUsage` no longer drops a complete first usage line when a backfill window
  begins exactly on a line boundary.
- A non-error line written in the same second as a 429 no longer clears the detected
  limit, so the "Limited" state is preserved.

## [1.1.0]

### Added

- A vitest unit-test suite (22 tests) for the core data layer, and a CI step that
  runs typecheck + tests on every push.

### Fixed (from an adversarial review)

- **Token scanner**: bounded per-file reads (no out-of-memory on a large delta), the
  offset now always advances (no infinite re-read loop), and offsets advance by
  byte length so multi-byte UTF-8 no longer drifts/double-counts.
- **Resume sweep**: self-chained with `setTimeout` so a slow step can no longer
  overlap and type into the wrong tab; it re-verifies the active tab and that VS Code
  is frontmost immediately before typing.
- **Keychain read** is now async (`execFile`), so it no longer blocks the extension
  host for up to 5s every 90s.
- **Atomic writes** (temp + rename) for the token offsets/buckets and limits history,
  and `readJson` now rejects a truncated `null`/array so a partial write can't crash
  or double-count the scan.

## [1.0.1]

### Fixed

- Official usage gauges going stale ("updated Nh ago"): replaced the Node
  `https.request` call (which intermittently timed out in the extension host and
  threw an internal `reading 'req'` error on destroy) with the global `fetch` API and
  an abort timeout. Usage now refreshes reliably every ~90s.
- Hardened tree rendering with a per-item guard and added a debug log
  (`~/.claude/session-monitor/csm-debug.log`) for diagnosis.

## [1.0.0]

First public release.

### Added

- Activity Bar panel listing every interactive Claude Code session, grouped by live
  state: Limited / Waiting for you / Your turn / Working / Ended.
- Per-session CPU% and RAM, a total-load summary, and a 🔥 flag for CPU hogs.
- Official **Session (5h)** and **Weekly (7d)** usage gauges (% used, % left, reset
  countdown) via `api.anthropic.com/api/oauth/usage`, plus a rolling token-usage
  trend with an hourly chart.
- In-VS-Code toasts and native macOS notifications on limit/waiting transitions.
- Stuck-session alert for working sessions that go silent.
- Staggered **Resume All** that auto-types resume across sessions one per minute to
  avoid hitting the rate limit after an outage.
- Activity Bar badge, "needs-you only" filter, click-to-jump to a session's tab, and
  clear/remove of ended sessions.
- One-command hook installer (`scripts/install.sh`).
