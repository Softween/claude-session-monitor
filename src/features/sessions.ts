/**
 * The session list: this Mac's Claude sessions and those of Codex, without the dismissed ones,
 * each with its project and account, then the other Macs' beside them. Everything that acts
 * on a session reads `rows()`, which holds this Mac's sessions as this window lists them.
 */
import * as path from "path";
import type * as vscode from "vscode";
import { ClosedTabs, type TabLook } from "../closedTabs";
import { MOVED, markFollowed, parseWatch, type WatchEntry } from "../closingBuckets";
import { continuityDir, readText } from "../continuity";
import { DEFAULT_ENTRYPOINTS, type RecentTranscript } from "../core";
import type { Dismissals } from "../dismissals";
import { TabClaims, type TabSessions } from "../editorRecord";
import type { AccountState } from "../kernel/accountState";
import { claudeTabs, type ClaudeTab } from "../kernel/editorTabs";
import type { Kernel } from "../kernel/features";
import type { Cycle } from "../kernel/scheduler";
import type { SessionTerminals } from "../kernel/sessionTerminals";
import { MachineLink, type Peers } from "../machines";
import { projectOf, readProjectRules } from "../projects";
import { CockpitStateReader, cockpitStateFile, mergeCockpitSessions } from "../providers/cockpit";
import { mergeProviderSessions } from "../providers/registry";
import { RelayTranscripts, ServedTabs, livesHere } from "../remoteTabs";
import type { SessionView } from "../providers/types";
import type { StageGuard } from "../safeStage";
import { SessionAccounts } from "../sessionAccounts";
import { SessionCollector } from "../sessionCollector";
import { SUMMARY_EVERY_SEC, SessionDrops, liveKeys, sessionSummary } from "../sessionLog";
import { readRelays, runningSessions } from "../wakeTabs";
import type { CodexFeature } from "./codex";

export interface SessionListDeps {
  stages: StageGuard;
  accounts: AccountState;
  codex: Pick<CodexFeature, "snapshot" | "sessionAccounts">;
  terminals: SessionTerminals;
  dismissals: Dismissals;
  tabSessions: TabSessions<vscode.Tab>;
  recent(): RecentTranscript[];
  workspaceOnly(): boolean;
  openElsewhere(): ReadonlySet<string>; // ended sessions another window lists as open because it has their tab
  openTabsChanged(): void; // the health file should list openTabs() now
  worksOn(v: SessionView): readonly string[]; // the ids of the other Macs a command of the session works on right now
  attached(): boolean; // clientPing.ts: a host without an editor hands its rows to nobody
}

/** What one refresh found. */
export interface FoundSessions {
  now: number;
  allViews: SessionView[]; // this Mac's sessions, as this window lists them
  shared: SessionView[]; // the same for every window: what leaves this computer
  shown: SessionView[]; // allViews and the other Macs', for the Sessions view alone
  peer: Peers | null; // the other Macs
  watch: ReadonlyMap<string, WatchEntry> | null; // continuity's status.json watch map, while the channel is on
  projectRules: ReturnType<typeof readProjectRules>;
}

export interface SessionList {
  collect(cycle: Cycle): Promise<FoundSessions | undefined>; // undefined: the window closed meanwhile
  rows(): SessionView[];
  openTabs(): string[]; // ended sessions this window lists as open because it has their tab: the other windows read them in its health file
  held(): ReadonlyMap<string, ClaudeTab>; // the tab each listed session has in this window, by session id
  listedOn(key: string): string | undefined; // the other Mac whose list has that session, none of them ended
  tabsClosed(tabs: readonly vscode.Tab[]): boolean; // they left this window; true: the list has fewer sessions now
  hide(v: SessionView, gone: boolean): void; // the row was closed, or it was not after all
  hidden(v: SessionView): boolean; // its tab or its row was closed, and nothing says that it goes on
  forget(): void; // the next refresh reads every session anew
}

export function sessionList(kernel: Kernel, deps: SessionListDeps): SessionList {
  const { allowed, log } = kernel;
  const { claudeEnabled, codexEnabled, enabledProviders } = kernel.config;
  const { configuration: cfg, workspaceCwd } = kernel.host;
  const collector = new SessionCollector();
  const cockpitState = new CockpitStateReader({ file: cockpitStateFile(), log: (line) => log(line, "cockpit") }); // inert without its file
  const machineLink = new MachineLink();
  const sessionAccounts = new SessionAccounts();
  const sessionDrops = new SessionDrops(); // one log line when 5+ live sessions are gone within 60 s
  let rows: SessionView[] = [];
  let openTabs: string[] = [];
  let held: ReadonlyMap<string, ClaudeTab> = new Map();
  const closedTabs = new ClosedTabs<vscode.Tab>();
  let tabsNow: readonly ClaudeTab[] = []; // this window's, at the last refresh
  let relayPids: ReadonlyMap<string, number> = new Map(); // the processes that relay the tab of a session on another Mac, by session id
  let listed: SessionView[] = []; // what the last refresh showed
  let tellNow = false; // a tab was closed: the other Macs hear of it with the next refresh
  const relayTranscripts = new RelayTranscripts();
  const servedTabs = new ServedTabs();
  let served: ReadonlyMap<string, string> = new Map(); // sessions of this Mac whose tab is on another, with that Mac's id
  let remoteTabs: ReadonlyMap<string, boolean> = new Map(); // sessions of another Mac with a running tab on this one; true: its transcript is here, so this one's list speaks for it
  let others: ReadonlyMap<string, string | undefined> = new Map(); // the sessions the other Macs list, by key, with that Mac's name
  let movesElsewhere: Peers["moves"] = new Map(); // of the last refresh: the other Macs are read after this one's sessions
  let lastSessLog = 0;

  /** This Mac's Claude sessions; undefined when collecting them failed. */
  async function collectClaude({ now, clock }: Cycle, wsOnly: boolean): Promise<SessionView[] | undefined> {
    const c = cfg();
    try {
      tabsNow = claudeTabs(deps.tabSessions);
      const tabs = new TabClaims([...tabsNow]);
      const tabsHere: string[] = [];
      const relays = await clock.wait(readRelays());
      relayPids = new Map(relays.map((s) => [s.sessionId, s.pid]));
      served = await clock.wait(servedTabs.read());
      const copies = await clock.wait(relayTranscripts.find(relays.map((s) => s.sessionId)));
      const copied = new Set(copies.map((t) => t.sessionId));
      remoteTabs = new Map(relays.filter((s) => s.status === "idle" || copied.has(s.sessionId)).map((s) => [s.sessionId, copied.has(s.sessionId)]));
      const cockpit = await clock.wait(cockpitState.read()); // the sessions the Cockpit panel holds (providers/cockpit.ts)
      const collected = await collector.collect({
        now,
        extraTranscripts: [...deps.recent(), ...copies],
        movesElsewhere,
        allowedEntrypoints: DEFAULT_ENTRYPOINTS,
        maxAgeSec: c.get<number>("recentScanMaxAgeHours", 6) * 3600,
        hideEndedOlderThanSec: c.get<number>("hideEndedAfterMinutes", 30) * 60,
        workspaceCwd: wsOnly ? workspaceCwd() : undefined,
        showEnded: c.get<boolean>("showEnded", false),
        closingMarkers: c.get<boolean>("closingStatusMarkers", false),
        running: runningSessions,
        remoteTabs: relays,
        resumePids: deps.terminals.resumed.livePids(),
        runs: (titles, sid) => void tabs.take(sid, titles),
        hasOpenTab: (labels, sid) => {
          const open = tabs.take(sid, labels);
          if (open) tabsHere.push(sid);
          return open;
        },
        openElsewhere: deps.openElsewhere(),
        hostedSessions: new Set(cockpit.sessions.map((s) => s.sessionId)),
        onError: (sid, e) => deps.stages.fail(`collect ${sid}`, e),
      }, clock);
      held = tabs.held;
      const claudeViews = mergeCockpitSessions(collected, cockpit, { now, workspaceCwd: wsOnly ? workspaceCwd() : undefined });
      if (tabsHere.sort().join() !== openTabs.join()) {
        openTabs = tabsHere;
        deps.openTabsChanged();
      }
      return claudeViews;
    } catch (e) {
      deps.stages.fail("collect", e);
      return undefined;
    }
  }

  /** A failed collect or another provider or workspace filter starts the drop watch over (sessionLog.ts). */
  function noteDrops(views: SessionView[], collected: boolean, wsOnly: boolean): void {
    const listScope = collected ? JSON.stringify([enabledProviders(), wsOnly && workspaceCwd()]) : "collect failed";
    const dropped = deps.stages.safe("session drops", () => sessionDrops.observe(liveKeys(views.filter((v) => v.here === undefined)), listScope, Date.now()));
    if (dropped) log(dropped);
  }

  /** `views` with the account each runs on. */
  async function withAccounts(views: SessionView[], { clock, disposed }: Cycle): Promise<SessionView[]> {
    if (claudeEnabled()) {
      const recorded = await clock.wait(sessionAccounts.read(views.filter((v) => v.provider === "claude").map((v) => v.sessionId), Date.now()));
      if (disposed()) return views;
      const emails = new Map(deps.accounts.file.accounts.map((a) => [a.id, a.email] as const));
      views = views.map((v) => (v.provider === "claude" ? { ...v, account: emails.get(recorded.get(v.sessionId) ?? v.ownerId ?? "") } : v));
    }
    if (codexEnabled()) {
      const known = await clock.wait(deps.codex.sessionAccounts(views, Date.now()));
      if (disposed()) return views;
      views = views.map((v) => (v.provider === "codex" ? { ...v, account: known.get(v.sessionId) } : v));
    }
    return views;
  }

  /** `v` with the Mac that has its tab, when that is another one. */
  function withTab(v: SessionView, peer: Peers | null): SessionView {
    const seat = v.runsOn ? undefined : served.get(v.sessionId);
    if (!seat) return v;
    const tabOn = peer?.names.get(seat) ?? seat;
    return { ...v, tabOn, tooltip: `${v.tooltip}\ntab: in a window of ${tabOn}` };
  }

  /** `v` with the Macs a command of it works on right now. */
  function withWork(v: SessionView, peer: Peers | null): SessionView {
    const worksOn = deps.worksOn(v).flatMap((id) => peer?.names.get(id) ?? []);
    return worksOn.length ? { ...v, worksOn, tooltip: `${v.tooltip}\na command of it works on: ${worksOn.join(", ")}` } : v;
  }

  /** `v` with what only the Mac it lives on knows: its name, the account, the Macs its commands work on, and that the session is at work while its tab here waits to be shown, or was moved. */
  function named(v: SessionView, peer: Peers | null): SessionView {
    if (!v.runsOn) return v;
    const runsOn = peer?.names.get(v.runsOn) ?? v.runsOn;
    const there = peer?.views.find((p) => p.key === v.key);
    const mine = { ...v, runsOn, machineId: v.runsOn, wakeAhead: peer?.wakes.get(v.sessionId), account: there?.account ?? v.account, worksOn: there?.worksOn, tooltip: `${v.tooltip}\ncomputer: ${runsOn}` };
    const goesOn = there?.bucket === "working" && held.has(v.sessionId) && !remoteTabs.has(v.sessionId);
    if (!there || !(goesOn || there.sub === MOVED)) return mine;
    const { bucket, sub, stale, tooltip } = there;
    return { ...mine, bucket, sub, stale, tooltip, resetText: undefined, limitKind: undefined, closing: undefined, closingTiming: undefined };
  }

  /** The other Macs' sessions beside `allViews`; hands this Mac's to them. */
  function withPeers({ allViews, shared, peer, projectRules }: Omit<FoundSessions, "shown">): SessionView[] {
    if (peer && allowed("sharedFiles") && deps.attached()) {
      void machineLink.write(shared.filter((v) => !closedTabs.hides(v)), Date.now(), tellNow).catch((e: unknown) => deps.stages.fail("machine rows", e));
      tellNow = false;
    }
    // A session that lives on another Mac has a row from there and one here. While its tab is here that one counts, also when it
    // is left out (an empty tab, one the user removed); when only a copy is here, the other.
    const guests = new Set(allViews.filter((v) => v.runsOn && held.has(v.sessionId)).map((v) => v.sessionId));
    // An idle tab without a transcript is one nobody wrote in, unless the panel of its own Mac, which leaves such tabs out, lists it.
    const empty = (v: SessionView): boolean => remoteTabs.get(v.sessionId) === false && !peer?.listed.has(v.key);
    const theirs = (peer?.views ?? [])
      .filter((v) => enabledProviders().includes(v.provider) && !remoteTabs.get(v.sessionId) && !empty(v) && !guests.has(v.sessionId))
      .map((v) => ({ ...v, project: v.project ?? projectOf(projectRules, { cwd: v.cwd, title: v.title }) }));
    if (!theirs.length) return allViews;
    const away = deps.dismissals.list(theirs);
    const there = new Set(away.map((v) => v.key));
    const copy = (v: SessionView): boolean => !!v.runsOn || (v.bucket === "ended" && !livesHere(v.sessionId));
    return mergeProviderSessions(away, allViews.filter((v) => !there.has(v.key) || !copy(v))); // any other session two Macs know (moved over) shows once, where it was active last
  }

  function look(): TabLook<vscode.Tab> {
    const own = rows.flatMap((v): [string, number][] => (v.pid ? [[v.sessionId, v.pid]] : []));
    return { tabs: tabsNow, held, pids: new Map([...own, ...relayPids]) };
  }

  function tabsClosed(tabs: readonly vscode.Tab[]): boolean {
    const before = look();
    const known = tabs.filter((tab) => closedTabs.add(tab, before, listed, Date.now())).length > 0;
    tellNow ||= known;
    return known;
  }

  function hide(v: SessionView, gone: boolean): void {
    if (gone) closedTabs.hide(v, look(), Date.now());
    else closedTabs.show(v.sessionId);
  }

  async function collect(cycle: Cycle): Promise<FoundSessions | undefined> {
    const { now, clock, disposed } = cycle;
    const wsOnly = deps.workspaceOnly();
    const claudeViews = claudeEnabled() ? await collectClaude(cycle, wsOnly) : [];
    if (disposed()) return undefined;
    let allViews = mergeProviderSessions(claudeViews ?? [], codexEnabled() ? deps.codex.snapshot().sessions : []);
    noteDrops(allViews, claudeViews !== undefined, wsOnly);
    allViews = deps.dismissals.list(allViews);
    const projectRules = readProjectRules(cfg().get<unknown>("projects", []));
    if (projectRules.length) {
      allViews = allViews.map((v) => ({
        ...v,
        project: projectOf(projectRules, { cwd: v.cwd, title: v.title, prompt: v.lastPrompt, refs: v.toolRefs }),
      }));
    }
    allViews = await withAccounts(allViews, cycle);
    if (disposed()) return undefined;
    const watch = allowed("continuity") && claudeEnabled() && kernel.config.continuity() ? parseWatch(readText(path.join(continuityDir(), "status.json")), now) : null;
    // What leaves this computer (the other Mac, the phone) is one list that every window writes in turn, so it counts
    // the tabs of all windows. This window's own list, and everything that acts on a session, keeps to its own tabs.
    const shared = markFollowed(allViews, watch);
    allViews = shared.flatMap((v) => (v.here === undefined ? [v] : v.here ? [{ ...v.here, project: v.project, account: v.account }] : []));
    rows = allViews;
    const peer = claudeEnabled() && !wsOnly ? await clock.wait(machineLink.read(now)) : null;
    if (disposed()) return undefined;
    others = new Map(peer?.views.map((v) => [v.key, v.machine]));
    movesElsewhere = peer?.moves ?? movesElsewhere;
    allViews = rows = allViews.map((v) => withWork(withTab(named(v, peer), peer), peer));
    const found = { now, allViews, shared: shared.filter((v) => !v.runsOn || !peer?.listed.has(v.key)).map((v) => withWork(v, peer)), peer, watch, projectRules }; // what its own Mac's panel reports leaves from there
    closedTabs.update(look(), Date.now());
    const shown = (listed = closedTabs.list(withPeers(found), Date.now()));
    if (now - lastSessLog >= SUMMARY_EVERY_SEC) {
      lastSessLog = now;
      log(sessionSummary(allViews, deps.dismissals.size));
    }
    return { ...found, shown };
  }

  return { collect, rows: () => rows, openTabs: () => openTabs, held: () => held, listedOn: (key) => others.get(key), tabsClosed, hide, hidden: (v) => closedTabs.hides(v), forget: () => collector.forget() };
}
