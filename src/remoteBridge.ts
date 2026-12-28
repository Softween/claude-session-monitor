/**
 * remoteBridge.ts — vscode glue for the optional remote bridge. Off unless
 * `claudeSessionMonitor.remote.url` is set AND a token is stored (SecretStorage
 * key `csm.remote.token`). When on it pushes the panel's snapshot to
 * `<url>/fleet/ingest` (on change, >= 10 s apart, 2 min heartbeat) and long-polls
 * `<url>/fleet/commands` (one request ~every 25 s), running each command through
 * the extension's existing actions and posting its result. A command runs only
 * when the paired device's signature on it checks out (remoteSigned.ts), and
 * then as built from its signed type and arguments.
 */
import { execFile } from "child_process";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { liveMarkers } from "./answers";
import { GitInfo } from "./gitInfo";
import { machineHost, readPinnedHost } from "./machineHost";
import type { Commands } from "./kernel/router";
import type { PeerSendResult } from "./peerSend";
import type { SessionView } from "./providers/types";
import {
  BRIDGE_FEATURES,
  SYSCTL,
  MAX_COMMANDS_PER_POLL,
  allowedCommandTypes,
  buildSnapshot,
  checkRemoteUrl,
  runTool,
  commandRefusal,
  originMatches,
  parseStoredToken,
  nextBackoff,
  pressureLabel,
  readCappedBody,
  readCappedBytes,
  MachineSampler,
  shouldPush,
  snapshotHash,
  type FleetAutoResume,
  type SnapshotAccountInput,
  type StoredRemoteToken,
} from "./remote";
import { cwdRoots } from "./remoteCwds";
import { createDeviceGate, pairedDevices, type DeviceCheck, type PairedLookup } from "./remoteDevices";
import { RemoteForwarder, TIMED_OUT, canStart, type ForwardDeps } from "./remoteForward";
import { IMAGE_MAX_BYTES, attachImages, type ImageRef } from "./remoteImages";
import { sanitizeRemoteLine } from "./remoteInput";
import { checkSigned, nodeNonces } from "./remoteSigned";
import type { SeenIds } from "./seenIds";

export const REMOTE_TOKEN_KEY = "csm.remote.token";
const POLL_WAIT_SEC = 25;
const POLL_TIMEOUT_MS = (POLL_WAIT_SEC + 10) * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 30_000;
const TOKEN_COMMAND_TIMEOUT_MS = 15_000;
const NOT_CHECKED = "the command could not be checked on this Mac";
/** What a cleared token leaves in the store: not deleted and not empty (VS Code may read that as never set), so remote.tokenCommand does not fill it again. */
const CLEARED = JSON.stringify({ cleared: true });
const MIN_POLL_CYCLE_MS = 20_000; // an early empty answer never turns the long-poll into a busy loop
const PRESSURE_SAMPLE_MS = 30_000;
const FLUSH_WAIT_MS = 5_000; // how long a finished newSession waits for the snapshot that lists it

export interface FleetCommand {
  id: string;
  type: string;
  sessionId?: string | null;
  text?: string | null;
  account?: string | null;
  cwd?: string | null;
  enabled?: boolean | null;
  toolUseId?: string | null;
  answers?: unknown;
  /** Pictures for send or interrupt (remoteImages.ts), gone once their paths are in `text` */
  images?: ImageRef[];
  createdAt?: number;
  /** the paired device that queued it (the relay's device token id); null or missing for none */
  deviceId?: string | null;
  /** the device's signature (remoteSigned.ts): the signed text and its base64 Ed25519 signature, carried unchanged by the relay */
  signed?: string | null;
  sig?: string | null;
}

export interface CommandOutcome { ok: boolean; message: string }

/**
 * One remote delivery path's answer. `skip`: the path does not apply here and
 * nothing was written or typed, so the next path may run. Any other failure is
 * final: the command stops there and never reaches a second path.
 */
export type PathAttempt = { ok: true } | { ok: false; skip: boolean; reason: string; detail?: string };

export const TYPED_REASON: Record<string, string> = {
  "not-frontmost": "VS Code not frontmost (Mac locked or another app in front)",
  "tab-mismatch": "the session's tab could not be made active",
  accessibility: "macOS Accessibility permission missing for VS Code",
  aborted: "typing was interrupted",
  keystroke: "keystroke failed",
  "not-prompt": "the Claude prompt input does not have the keyboard focus",
  interrupted: "typing stopped midway (the keyboard focus or the tab changed); Return was not pressed",
};

/**
 * Remote `send`: exactly one delivery path, tried in this order: (a) the VS Code
 * terminal that hosts the session, (b) keystrokes into the session's Claude tab
 * (only when VS Code is frontmost and that tab is active), (c) the session's
 * uds-messaging inbox. The first path that applies ends the command, whatever
 * its result (a rejected input included). Every path checks `text` with
 * sanitizeRemoteLine: (a) and (b) themselves, (c) here, and the inbox gets the
 * checked line. The inbox is last, so nothing is ever typed after it accepted a
 * frame; `unconfirmed` is an accepted frame that the session has not shown yet,
 * reported as pending.
 */
export async function deliverText(o: {
  text: string;
  terminal: () => Promise<PathAttempt>;
  typed: () => Promise<PathAttempt>;
  uds: (line: string) => Promise<PeerSendResult>;
  signal?: AbortSignal; // aborted once the command's time is up: no further path runs
  deadline?: number; // epoch ms, when that is: the inbox send does not start with less than 10 s left
}): Promise<CommandOutcome> {
  const skipped: string[] = [];
  const stopped: CommandOutcome = { ok: false, message: TIMED_OUT };
  for (const [via, run] of [["terminal", o.terminal], ["typed", o.typed]] as const) {
    if (o.signal?.aborted) return stopped;
    let r: PathAttempt;
    try {
      r = await run();
    } catch (e) {
      r = { ok: false, skip: false, reason: "error", detail: String(e) };
    }
    if (r.ok) return { ok: true, message: `delivered via ${via}` };
    const why = r.detail ? `${r.reason} (${r.detail})` : r.reason;
    if (!r.skip) return { ok: false, message: `not delivered via ${via}: ${why}` };
    skipped.push(`${via}: ${why}`);
  }
  const checked = sanitizeRemoteLine(o.text);
  if (!checked.ok) return { ok: false, message: `not delivered via inbox: ${checked.reason}` };
  if (o.signal?.aborted || !canStart(o.deadline)) return stopped;
  let r: PeerSendResult;
  try {
    r = await o.uds(checked.line);
  } catch (e) {
    return { ok: false, message: `not delivered: ${skipped.join("; ")}; inbox error: ${String(e)}` };
  }
  if (r.ok) return { ok: true, message: `delivered via inbox (${r.confirmed}, msg_id ${r.msgId})` };
  if (r.code === "unconfirmed") return { ok: true, message: "delivered via inbox (pending in the session)" };
  return { ok: false, message: `not delivered: ${skipped.join("; ")}; inbox ${r.code}: ${r.error}` };
}

export interface RemoteBridgeDeps {
  log: (msg: string) => void;
  register: (commands: Commands) => void;
  accounts: () => { accounts: SnapshotAccountInput[]; bestId: string | null };
  /**
   * runs a command; `signal` aborts once the command's 60 s are up, at `deadline` (epoch ms), and it then
   * types and sends nothing more; keystroke typing and a socket send do not start with less than 10 s left
   */
  execute: (cmd: FleetCommand, signal: AbortSignal, deadline: number) => Promise<CommandOutcome>;
  /** hands a tab-bound command to the window holding its session (remoteForward.ts); without it every command runs here */
  forward?: ForwardDeps;
  /** the sessions this window holds changed (remoteForward.ts): its health file should list them now */
  holdsChanged?: () => void;
  /** the name pinned for this machine (machineHost.ts), read at every bridge start */
  pinnedHost?: () => string | undefined;
  /** folders a remote newSession may use (remoteCwds.ts), sent with every snapshot */
  allowedCwds?: () => string[];
  /** a limited row's auto-resume state (autoResume.ts), sent on limited rows */
  autoResume?: (v: SessionView) => FleetAutoResume | null;
  /** which paired devices may run commands (remoteDevices.ts); registerRemoteBridge uses ~/.claude/session-monitor/remote/devices.json unless given */
  devices?: DeviceCheck;
  /** the nonces of the signed commands taken so far (remoteSigned.ts); registerRemoteBridge uses ~/.claude/session-monitor/remote/nonces unless given */
  nonces?: Pick<SeenIds, "claim">;
  /** where a send's pictures are saved (remoteImages.ts); ~/.claude/state/fleet-inbox unless given */
  imagesDir?: string;
}

interface BridgeCfg { url: string; host: string; token: string }

class HttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`HTTP ${status}${body ? ": " + body.slice(0, 200) : ""}`);
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

export class RemoteBridge implements vscode.Disposable {
  private cfg: BridgeCfg | undefined;
  private stop: AbortController | undefined;
  private lastHash = "";
  private lastPushTs = 0;
  private pushRetryAt = 0;
  private pushBackoff = 0;
  private pushInflight = false;
  private forceAfter = 0; // a snapshot built at or after this time goes out without the 10 s gap
  private lastPushBuiltAt = 0; // when the last snapshot that reached the relay was built
  private lastPollTs = 0;
  private lastError = "";
  private lastErrorTs = 0;
  private pressure: string | null = null;
  private readonly machine = new MachineSampler();
  private lastPressureSample = 0;
  private restartSeq = 0;
  private warnedOrigin = ""; // url whose origin mismatch was already shown once
  private readonly gitInfo = new GitInfo(); // per-cwd branch / changes / PR, only asked while the bridge runs
  private readonly forwarder: RemoteForwarder; // runs the commands, here or in the window holding the session
  private handling = 0; // commands under way: the relay's from their check to their answer, and the ones another window hands over

  private readonly userAgent: string;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly deps: RemoteBridgeDeps & { devices: DeviceCheck; nonces: Pick<SeenIds, "claim"> },
  ) {
    // Cloudflare answers 403 (error 1010) to generic fetch user agents.
    const version = (ctx.extension?.packageJSON as { version?: string } | undefined)?.version ?? "0.0.0";
    this.userAgent = `claude-session-monitor/${version}`;
    // A command another window hands over passes the same refusal step here, without asking about its device.
    this.forwarder = new RemoteForwarder(
      (cmd, signal, deadline) => this.handle(() => deps.execute(cmd, signal, deadline)),
      (cmd) => (this.cfg && this.stop ? this.refusal(cmd, this.cfg, this.stop.signal, false) : Promise.resolve("the bridge stopped")),
      deps.forward,
    );
  }

  get running(): boolean {
    return !!this.cfg;
  }

  busy(): boolean {
    return this.handling > 0 || this.forwarder.busy();
  }

  private async handle<T>(work: () => Promise<T>): Promise<T> {
    this.handling++;
    try {
      return await work();
    } finally {
      this.handling--;
    }
  }

  /** While the bridge runs: the sessions whose tab or terminal this window holds (remoteForward.ts), for its health file. */
  held(): string[] | undefined {
    return this.cfg ? this.forwarder.holdings() : undefined;
  }

  /** (Re)read url + host + token; start when url and token are present, otherwise stay off. */
  async restart(): Promise<void> {
    const seq = ++this.restartSeq;
    this.halt();
    const rawUrl = remoteSetting("remote.url");
    const host = machineHost(this.deps.pinnedHost?.(), vscode.env.remoteName, remoteSetting("remote.host"), os.hostname());
    if (!rawUrl) return;
    const checked = checkRemoteUrl(rawUrl);
    const raw = await this.ctx.secrets.get(REMOTE_TOKEN_KEY);
    const stored = raw === undefined && "url" in checked ? await this.commandToken(checked.url, checked.origin, seq) : parseStoredToken(raw);
    if (seq !== this.restartSeq) return; // a newer restart won
    if (!stored) return;
    if ("error" in checked) {
      this.fail(checked.error);
      return;
    }
    const url = checked.url;
    if (!originMatches(stored.origin, url)) {
      // The token is bound to the origin it was entered for: a changed url never receives it.
      this.fail(`remote.url origin ${checked.origin} differs from the token's origin ${stored.origin}; bridge stays off`);
      if (this.warnedOrigin !== url) {
        this.warnedOrigin = url;
        vscode.window.showWarningMessage(
          `Agent Sessions: the remote bridge token was saved for ${stored.origin}, not ${checked.origin}. Run "Agent Sessions: Set remote bridge token" again to use it with the new URL.`,
        );
      }
      return;
    }
    this.cfg = { url, host, token: stored.token };
    this.forwarder.start();
    this.stop = new AbortController();
    this.deps.log(`remote: bridge on (${url}, host ${host})`);
    void this.deps.devices.migrate(this.pairedLookup(this.cfg, this.stop.signal));
    void this.pollLoop(this.cfg, this.stop.signal);
  }

  /**
   * This VS Code's Secret Storage never had a token: the one the user's `remote.tokenCommand` prints, stored for the
   * url's origin. The store belongs to the computer in front of the user and serves its Remote-SSH windows too, so
   * someone who moves to another computer has the bridge back in every window. A token that was cleared stays cleared.
   */
  private async commandToken(url: string, origin: string, seq: number): Promise<StoredRemoteToken | null> {
    const [command, ...args] = remoteTokenCommand();
    if (!command) return null;
    const token = ((await runTool(command, args, TOKEN_COMMAND_TIMEOUT_MS)) ?? "").trim();
    // Stored only once the relay took it; without an answer (offline) this start uses it and the next one asks again.
    const taken = /^\S{32,}$/.test(token) && (await this.request({ url, host: "", token }, "GET", "/fleet/tokens", undefined, REQUEST_TIMEOUT_MS).then(() => true, () => false));
    // All this may take seconds: a token entered or cleared meanwhile, in any window, or a changed url wins.
    const since = await this.ctx.secrets.get(REMOTE_TOKEN_KEY);
    if (seq !== this.restartSeq || since !== undefined) return parseStoredToken(since);
    if (!/^\S{32,}$/.test(token)) {
      this.fail("remote.tokenCommand printed no token; bridge stays off");
      return null;
    }
    if (taken) {
      await this.ctx.secrets.store(REMOTE_TOKEN_KEY, JSON.stringify({ origin, token }));
      this.deps.log("remote: bridge token stored from remote.tokenCommand");
    }
    return { origin, token };
  }

  /** Called from the extension's poll cycle once the rows are resolved. */
  onRows(rows: SessionView[]): void {
    const cfg = this.cfg;
    if (!cfg) return;
    if (this.forwarder.observe(rows)) this.deps.holdsChanged?.();
    if (this.pushInflight) return;
    const now = Date.now();
    if (now < this.pushRetryAt) return;
    // One snapshot at a time: the machine sample is async, then the push.
    this.pushInflight = true;
    void this.push(cfg, rows, now).finally(() => {
      this.pushInflight = false;
    });
  }

  private async push(cfg: BridgeCfg, rows: SessionView[], now: number): Promise<void> {
    this.samplePressure(now);
    let body;
    try {
      const { accounts, bestId } = this.deps.accounts();
      const markers = liveMarkers(now / 1000); // AskUserQuestion hooks waiting for the phone
      body = buildSnapshot({
        host: cfg.host,
        rows,
        accounts,
        bestAccountId: bestId,
        machine: await this.machine.sample(this.pressure, rows.length),
        allowedCwds: this.deps.allowedCwds?.(),
        cwdRoots: remoteCwdRoots(),
        now,
        git: (cwd) => this.gitInfo.get(cwd),
        autoResume: this.deps.autoResume,
        answerable: (v) => {
          const m = v.provider === "claude" && v.askPending ? markers.get(v.sessionId) : undefined;
          return m ? { deadline: Math.floor(m.deadline) } : null;
        },
      });
    } catch (e) {
      this.fail("snapshot failed: " + String(e));
      return;
    }
    if (this.cfg !== cfg) return;
    const hash = snapshotHash(body);
    const forced = this.forceAfter > 0 && now >= this.forceAfter;
    if (!forced && !shouldPush({ changed: hash !== this.lastHash, lastPushTs: this.lastPushTs, now })) return;
    try {
      await this.request(cfg, "POST", "/fleet/ingest", body, REQUEST_TIMEOUT_MS, this.stop?.signal);
      if (this.cfg !== cfg) return;
      this.lastHash = hash;
      this.lastPushTs = Date.now();
      this.lastPushBuiltAt = now;
      if (forced) this.forceAfter = 0;
      this.pushBackoff = 0;
      this.pushRetryAt = 0;
    } catch (e) {
      if (this.cfg !== cfg) return;
      this.pushBackoff = nextBackoff(this.pushBackoff);
      this.pushRetryAt = Date.now() + this.pushBackoff;
      this.fail(`push failed (retry in ${this.pushBackoff / 1000}s): ${String(e)}`);
    }
  }

  status(): string {
    const at = (ts: number) => (ts ? new Date(ts).toLocaleTimeString() : "never");
    if (!this.cfg) {
      return `Remote bridge is off (set claudeSessionMonitor.remote.url and run "Agent Sessions: Set remote bridge token").${
        this.lastError ? ` Last error: ${this.lastError}` : ""
      }`;
    }
    return [
      `Remote bridge on · host ${this.cfg.host}`,
      `last push ${at(this.lastPushTs)}`,
      `last poll ${at(this.lastPollTs)}`,
      this.lastError ? `last error (${at(this.lastErrorTs)}): ${this.lastError}` : "no errors",
    ].join(" · ");
  }

  dispose(): void {
    this.restartSeq++;
    this.halt();
  }

  private halt(): void {
    const running = !!this.cfg;
    this.stop?.abort();
    this.stop = undefined;
    this.forwarder.stop();
    this.cfg = undefined;
    this.lastHash = "";
    this.lastPushTs = 0;
    this.pushRetryAt = 0;
    this.pushBackoff = 0;
    this.forceAfter = 0;
    if (running) this.deps.holdsChanged?.(); // the health file lists no held session now: no window hands this one a command
  }

  private fail(msg: string): void {
    this.lastError = msg;
    this.lastErrorTs = Date.now();
    this.deps.log("remote: " + msg);
  }

  private samplePressure(now: number): void {
    if (process.platform !== "darwin" || now - this.lastPressureSample < PRESSURE_SAMPLE_MS) return;
    this.lastPressureSample = now;
    execFile(SYSCTL, ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 2000 }, (err, stdout) => {
      const n = err ? NaN : Number(String(stdout).trim());
      this.pressure = pressureLabel(Number.isFinite(n) ? n : null);
    });
  }

  private async pollLoop(cfg: BridgeCfg, signal: AbortSignal): Promise<void> {
    let backoff = 0;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        const data = (await this.request(
          cfg,
          "GET",
          `/fleet/commands?host=${encodeURIComponent(cfg.host)}&wait=${POLL_WAIT_SEC}&features=${BRIDGE_FEATURES.join(",")}`,
          undefined,
          POLL_TIMEOUT_MS,
          signal,
        )) as { commands?: FleetCommand[] } | undefined;
        if (signal.aborted) return;
        this.lastPollTs = Date.now();
        backoff = 0;
        const commands = Array.isArray(data?.commands) ? data!.commands.slice(0, MAX_COMMANDS_PER_POLL) : [];
        for (const cmd of commands) {
          if (signal.aborted) return;
          await this.handle(() => this.runCommand(cfg, cmd, signal));
        }
        const elapsed = Date.now() - started;
        if (!commands.length && elapsed < MIN_POLL_CYCLE_MS) await sleep(MIN_POLL_CYCLE_MS - elapsed, signal);
      } catch (e) {
        if (signal.aborted) return;
        backoff = nextBackoff(backoff);
        this.fail(`command poll failed (retry in ${backoff / 1000}s): ${String(e)}`);
        await sleep(backoff, signal);
      }
    }
  }

  private async runCommand(cfg: BridgeCfg, cmd: FleetCommand, signal: AbortSignal): Promise<void> {
    if (!cmd || typeof cmd.id !== "string" || !cmd.id) return;
    // The kill switch, the allowlist, the 2 min expiry, the device check and the signature answer before any action runs;
    // a command that runs gets 60 s, then its result says "timed out" and the loop moves on.
    let checked: FleetCommand | string;
    try {
      checked = await this.checked(cmd, cfg, signal);
      if (typeof checked !== "string") checked = await this.withImages(checked, cfg, signal);
    } catch (e) {
      this.fail(`command ${cmd.id.slice(0, 8)} not checked: ${String(e)}`); // e.g. a full disk: the nonce cannot be recorded
      checked = NOT_CHECKED; // the error text holds a path
    }
    let out: CommandOutcome;
    if (typeof checked === "string") {
      out = { ok: false, message: checked };
    } else {
      try {
        out = await this.forwarder.run(checked, signal);
      } catch (e) {
        out = { ok: false, message: String(e) };
      }
    }
    const type = typeof checked === "string" ? cmd.type : checked.type;
    this.deps.log(`remote: command ${type} ${cmd.id.slice(0, 8)} -> ${out.ok ? "ok" : "failed"}: ${out.message}`);
    // The phone reads the state after the result: let it list the new session or the new auto-resume state.
    if ((type === "newSession" || type === "autoResume") && out.ok) await this.flushSnapshot(signal);
    try {
      await this.request(
        cfg,
        "POST",
        `/fleet/commands/${encodeURIComponent(cmd.id)}/result`,
        { ok: out.ok, message: out.message.slice(0, 1000) },
        REQUEST_TIMEOUT_MS,
        signal,
      );
    } catch (e) {
      if (!signal.aborted) this.fail(`result post for ${cmd.id} failed: ${String(e)}`);
    }
  }

  /**
   * The command to run, or why it must not: the refusal step below, then the
   * device's signature (remoteSigned.ts), once, in the window that polled the
   * command and before it is claimed or handed over. What runs is built from the
   * signed type and arguments; a window it is handed to does not check it again.
   */
  private async checked(cmd: FleetCommand, cfg: BridgeCfg, signal: AbortSignal): Promise<FleetCommand | string> {
    const refusal = await this.refusal(cmd, cfg, signal, true);
    if (refusal) return refusal;
    const lookup = this.pairedLookup(cfg, signal);
    const signed = await checkSigned(cmd, {
      host: cfg.host,
      allowed: remoteAllowedCommands(),
      now: () => Date.now(),
      nonces: this.deps.nonces,
      devices: this.deps.devices,
      listed: async (id) => pairedDevices(await lookup()).find((d) => d.id === id),
    });
    return signed.ok ? signed.cmd : signed.refusal;
  }

  /** Append the pictures' paths to the signed message (remoteImages.ts) or refuse the whole command. */
  private async withImages(cmd: FleetCommand, cfg: BridgeCfg, signal: AbortSignal): Promise<FleetCommand | string> {
    const { images, ...rest } = cmd;
    if (!images) return cmd;
    if ((cmd.type !== "send" && cmd.type !== "interrupt") || !cmd.text?.trim()) return "only a message with text can carry pictures";
    const r = await attachImages(cmd.text, images, (id) => this.fetchImage(cfg, id, signal), this.deps.imagesDir);
    if (!r.ok) return r.reason;
    // The downloads take up to 30 s: commands may be off, or the device denied, by now.
    return (await this.refusal(rest, cfg, signal, false)) ?? { ...rest, text: r.text };
  }

  /** One uploaded picture (GET /fleet/uploads/<id>), at most 5 MB; undefined when the relay no longer has it. */
  private fetchImage(cfg: BridgeCfg, id: string, signal: AbortSignal): Promise<Buffer | undefined> {
    return this.exchange(cfg, "GET", `/fleet/uploads/${encodeURIComponent(id)}`, undefined, IMAGE_TIMEOUT_MS, signal, async (res) => {
      if (res.status === 404) return undefined;
      if (!res.ok) throw new HttpError(res.status, "");
      return readCappedBytes(res, IMAGE_MAX_BYTES);
    });
  }

  /**
   * Why `cmd` must not run in this window, or null to run it: commands are off,
   * its type is not allowed or it is older than 2 min (remote.ts commandRefusal),
   * by this window's settings, then its device is not confirmed on this Mac
   * (remoteDevices.ts). Asked before any action runs, for a relay command and for
   * a command another window handed to this one (remoteForward.ts). Only with
   * `ask` does an unknown device raise the question here: the window that got a
   * command from the relay asks, the window it hands the command to never does.
   */
  private async refusal(cmd: FleetCommand, cfg: BridgeCfg, signal: AbortSignal, ask: boolean): Promise<string | null> {
    return (
      commandRefusal(cmd, Date.now(), remoteFlag("remote.acceptCommands"), remoteAllowedCommands()) ??
      (await this.deps.devices.refusal(cmd.deviceId, this.pairedLookup(cfg, signal), ask)) // then only a device confirmed on this Mac
    );
  }

  /**
   * Send the next snapshot without the 10 s gap and wait (up to 5 s) until one
   * built after this call reached the relay, so a phone that reads the result
   * finds the new session in its next state read.
   */
  private async flushSnapshot(signal: AbortSignal): Promise<void> {
    const after = Date.now();
    this.forceAfter = after;
    while (!signal.aborted && this.lastPushBuiltAt < after && Date.now() - after < FLUSH_WAIT_MS) await sleep(250, signal);
  }

  /** The relay's paired devices (GET /fleet/tokens) for the device check. */
  private pairedLookup(cfg: BridgeCfg, signal: AbortSignal): PairedLookup {
    return () => this.request(cfg, "GET", "/fleet/tokens", undefined, REQUEST_TIMEOUT_MS, signal);
  }

  /**
   * One JSON request with a timeout; resolves the envelope's `data`, throws on HTTP
   * or envelope errors, on any redirect and on a body over 256 KB.
   */
  private request(cfg: BridgeCfg, method: "GET" | "POST", pathAndQuery: string, body: unknown, timeoutMs: number, outer?: AbortSignal): Promise<unknown> {
    return this.exchange(cfg, method, pathAndQuery, body, timeoutMs, outer, async (res) => {
      const text = await readCappedBody(res);
      if (!res.ok) throw new HttpError(res.status, text);
      let json: { success?: boolean; data?: unknown; error?: { message?: string } };
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new Error("response is not JSON");
      }
      if (json.success === false) throw new Error(json.error?.message ?? "request failed");
      return json.data;
    });
  }

  /** One request with the bridge's token and a timeout, redirects refused; what `read` makes of the response. */
  private async exchange<T>(
    cfg: BridgeCfg,
    method: "GET" | "POST",
    pathAndQuery: string,
    body: unknown,
    timeoutMs: number,
    outer: AbortSignal | undefined,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    outer?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(cfg.url + pathAndQuery, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "User-Agent": this.userAgent,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ac.signal,
        redirect: "error",
      });
      try {
        return await read(res);
      } catch (e) {
        ac.abort(); // drop the rest of an oversized body
        throw e;
      }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * `remote.allowedCwds` as normalized roots (remoteCwds.ts cwdRoots), user (global)
 * value only like remote.url, so a workspace's .vscode/settings.json cannot widen it.
 */
export function remoteCwdRoots(): string[] {
  const v = vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<unknown>("remote.allowedCwds")?.globalValue;
  return cwdRoots(v, os.homedir());
}

/**
 * User (global) value only: url and host are application-scoped, and a workspace's
 * .vscode/settings.json must never redirect the bridge (and its bearer token).
 */
export function remoteSetting(key: "remote.url" | "remote.host"): string {
  const v = vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<string>(key)?.globalValue;
  return typeof v === "string" ? v.trim() : "";
}

/** `remote.tokenCommand` as program (absolute path) and arguments, user (global) value only like remote.url; [] when unset or anything else. */
export function remoteTokenCommand(): string[] {
  const v = vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<unknown>("remote.tokenCommand")?.globalValue;
  return Array.isArray(v) && v.every((a) => typeof a === "string") && path.isAbsolute(v[0] ?? "") ? v : [];
}

/** A boolean remote setting, user (global) value only like remote.url; unset means off. */
export function remoteFlag(key: "remote.acceptCommands" | "remote.typeFallback"): boolean {
  const v = vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<boolean>(key)?.globalValue;
  return typeof v === "boolean" ? v : false;
}

/** The command types a remote command may have (`remote.allowedCommands`), user (global) value only like remote.url. */
export function remoteAllowedCommands(): readonly string[] {
  return allowedCommandTypes(vscode.workspace.getConfiguration("claudeSessionMonitor").inspect<unknown>("remote.allowedCommands")?.globalValue);
}

/** Register the bridge, its two commands and its lifecycle hooks; returns the bridge for the poll cycle. */
export function registerRemoteBridge(ctx: vscode.ExtensionContext, deps: RemoteBridgeDeps): RemoteBridge {
  const bridge = new RemoteBridge(ctx, { ...deps, pinnedHost: deps.pinnedHost ?? readPinnedHost, devices: deps.devices ?? createDeviceGate(deps.log), nonces: deps.nonces ?? nodeNonces() });
  deps.register({
    "claudeSessionMonitor.setRemoteToken": async () => {
      const v = await vscode.window.showInputBox({
        title: "Agent Sessions: remote bridge token",
        prompt: "Bearer token for the remote bridge, bound to the origin of the current remote.url. Leave empty to clear it.",
        password: true,
        ignoreFocusOut: true,
      });
      if (v === undefined) return;
      if (v.trim()) {
        const checked = checkRemoteUrl(remoteSetting("remote.url"));
        if (!remoteSetting("remote.url") || "error" in checked) {
          vscode.window.showErrorMessage(
            `Agent Sessions: set claudeSessionMonitor.remote.url (user settings) first; the token is bound to its origin.${
              "error" in checked && remoteSetting("remote.url") ? " " + checked.error : ""
            }`,
          );
          return;
        }
        await ctx.secrets.store(REMOTE_TOKEN_KEY, JSON.stringify({ origin: checked.origin, token: v.trim() }));
        vscode.window.showInformationMessage(`Agent Sessions: remote bridge token saved for ${checked.origin}.`);
      } else {
        await ctx.secrets.store(REMOTE_TOKEN_KEY, CLEARED);
        vscode.window.showInformationMessage("Agent Sessions: remote bridge token cleared.");
      }
    },
    "claudeSessionMonitor.remoteStatus": () => {
      vscode.window.showInformationMessage(bridge.status());
    },
  });
  ctx.subscriptions.push(
    bridge,
    ctx.secrets.onDidChange((e) => {
      if (e.key === REMOTE_TOKEN_KEY) void bridge.restart();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      // acceptCommands / allowedCommands / typeFallback are read per command and need no restart.
      if (e.affectsConfiguration("claudeSessionMonitor.remote.url") || e.affectsConfiguration("claudeSessionMonitor.remote.host")) {
        void bridge.restart();
      }
    }),
  );
  void bridge.restart();
  return bridge;
}
