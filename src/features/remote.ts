/**
 * The remote bridge (remoteBridge.ts) as a kernel feature: optional, off until its
 * url and token are set. The commands it runs are in remoteCommands.ts, how they
 * reach a session in remoteTyping.ts, the folders it offers in remoteFolders.ts.
 */
import { findSessionTab } from "../kernel/editorTabs";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import type { SessionView } from "../providers/types";
import { registerRemoteBridge, type RemoteBridge, type RemoteBridgeDeps } from "../remoteBridge";
import { nodeForwardDeps } from "../remoteForward";
import { groupOf } from "../view";
import { remoteCommands, type RemoteCommandDeps } from "./remoteCommands";
import { remoteFolders } from "./remoteFolders";
import { remoteTyping, type RemoteTypingDeps } from "./remoteTyping";

export interface RemoteFeatureDeps extends RemoteCommandDeps, RemoteTypingDeps {
  accounts: RemoteBridgeDeps["accounts"];
  autoResume: RemoteCommandDeps["autoResume"] & { row: NonNullable<RemoteBridgeDeps["autoResume"]> };
  register: RemoteBridgeDeps["register"];
  dirs: { monitorDir: string; healthDir: string };
  holdsChanged(): void; // the health file should list the held sessions now
}

export interface RemoteFeature extends SwitchableFeature<{ shared: SessionView[] }> {
  held(): string[] | undefined; // the sessions this window holds, while the bridge runs
  busy(): boolean; // a command is being checked, run or answered
}

export function remoteFeature(kernel: Kernel, deps: RemoteFeatureDeps): RemoteFeature {
  let bridge: RemoteBridge | undefined;
  const folders = remoteFolders(kernel.ctx, deps.rows);
  const execute = remoteCommands(kernel, deps, folders, remoteTyping(deps, folders));

  /** This window holds the session for a tab-bound remote command (remoteForward.ts): a live terminal it started or registered, or its one matching tab. */
  function holds(v: SessionView): boolean {
    if (v.here !== undefined) return false; // another window has its tab
    if (deps.terminals.resumed.liveTerminalFor(v.sessionId)) return true;
    return v.provider === "claude" && groupOf(v) !== "ended" && findSessionTab(v, deps.rivalLabels(v)) !== null;
  }

  return {
    name: "remote bridge",
    enabled: () => bridge?.running === true,
    start() {
      bridge = registerRemoteBridge(kernel.ctx, {
        log: kernel.log,
        register: deps.register,
        accounts: deps.accounts,
        execute,
        allowedCwds: () => folders.allowed(),
        autoResume: deps.autoResume.row,
        // A tab-bound command goes to the window holding its session; the health file lists the sessions this one holds.
        forward: nodeForwardDeps({ win: kernel.host.win, ...deps.dirs, shared: () => kernel.allowed("sharedFiles"), holds, log: kernel.log }),
        holdsChanged: deps.holdsChanged,
      });
    },
    refresh: ({ shared }) => bridge?.onRows(shared),
    held: () => bridge?.held(),
    busy: () => bridge?.busy() === true,
  };
}
