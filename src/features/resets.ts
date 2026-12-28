/**
 * Limit resets (pure logic in ../resets.ts) as a kernel feature, on claude-switch installs only.
 * Each account's gift resets come with its own usage poll (usageRequest asks for the
 * cedar_ember block as well), so they cost no extra call. The last reading per account is
 * kept in resets-<accountUuid>.json next to the usage snapshots and loaded at the start, so a
 * reload shows it at once. A reset is spent only after a click and a modal confirm. Tokens
 * are never refreshed here and the active login is never written.
 */
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { MONITOR_DIR, type AccountsFile } from "../core";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import type { AgentProvider } from "../providers/types";
import {
  KIND_LABEL,
  RESET_KINDS,
  accountView,
  claimReset,
  claimUnresolved,
  cliUserAgent,
  describeClaim,
  fmtUseBy,
  parseResetsFile,
  pickGrant,
  refillText,
  resetsFilePath,
  resetsFileText,
  resetsTotal,
  summarize,
  usageRequest,
  withResetsLeft,
  type CedarEmber,
  type ResetGrant,
  type ResetKind,
  type ResetsEntry,
  type ResetsPayload,
  type UsageFail,
} from "../resets";
import { switchInstalled } from "../switchPanel";

const LOAD_EVERY_SEC = 30;
/** globalState: the claims without an answer yet, so that a reload or another window repeats one instead of spending a second reset. */
const UNRESOLVED_KEY = "csm.resets.unresolvedClaims";
const UNRESOLVED_MS = 24 * 3_600_000; // then a claim is a new one: an id the server never settles must not block its grant for good
/** "<accountId>|<grantId>" -> the claim's request_id and the time of its first try. */
export type UnresolvedClaims = Record<string, { id: string; at: number }>;

/** What the section needs of a usage card. */
interface ResetsCard {
  provider: AgentProvider;
  accountId?: string;
  label: string;
  active: boolean;
  hdr?: { name: string };
}

export interface ResetsFeatureDeps {
  accounts(): AccountsFile;
  usageFail(accountId: string): UsageFail | undefined; // how the account's latest usage poll failed
  /** Token and organization for a claim, never refreshed for it; `why` says what is missing. */
  credentials(accountId: string): Promise<{ token?: string; orgUuid?: string; why: string }>;
  mayClaim(): boolean; // false in observer mode, which tells the user why
  save(file: string, text: string): void; // private and atomic
  changed(): void; // redraw the Usage limits view
  unanswered: UnresolvedClaims; // this window's own: another window's globalState write can drop the stored one
}

export interface ResetsFeature extends SwitchableFeature<{ now: number }> {
  busy(): boolean; // a reset is being used
  /** The usage poll's request: it asks for the resets too only with claude-switch and the Claude Code CLI installed. */
  usageRequest(token: string): { url: string; headers: Record<string, string> };
  /** Keep the resets that came with an account's usage reading (ts in epoch s), in memory and on disk. */
  store(accountId: string, ts: number, status: CedarEmber): void;
  /** The section's payload: every Claude account the cards list, in card order, with its card's display name. */
  payload(cards: readonly ResetsCard[]): ResetsPayload;
  /** A Use click: the host picks the grant from its own listing (never from the webview), confirms in a modal, then claims. */
  use(key: string, clickedAt?: number): Promise<void>;
}

export function resetsFeature(kernel: Kernel, deps: ResetsFeatureDeps): ResetsFeature {
  const { log } = kernel;
  const { unanswered } = deps;
  const { globalState } = kernel.ctx;
  const byAccount = new Map<string, ResetsEntry>();
  const logged = new Map<string, string>(); // accountId -> last logged summary (a debug line only when it changes)
  let claiming = false;
  let done: { at: number } | null = null; // the last finished Use click (at = its click time)
  let cliUaCache: { at: number; ua: string | null } | undefined;
  let lastLoad = 0;
  const enabled = (): boolean => kernel.config.claudeEnabled() && switchInstalled();
  /** The newest claim per slot, whichever window made it. */
  const unresolved = (): UnresolvedClaims =>
    Object.fromEntries(
      [...Object.entries(globalState.get<UnresolvedClaims>(UNRESOLVED_KEY, {})), ...Object.entries(unanswered)]
        .filter(([, claim]) => Date.now() - claim.at < UNRESOLVED_MS)
        .sort(([, a], [, b]) => a.at - b.at), // of two entries for one slot the last one counts
    );
  const emailOf = (id: string | null | undefined): string | undefined => deps.accounts().accounts.find((a) => a.id === id)?.email;

  /** The Claude Code CLI's User-Agent, looked up at most once a minute; null when the CLI is not installed. */
  function cliUa(): string | null {
    if (!cliUaCache || Date.now() - cliUaCache.at > 60_000) {
      const ua = cliUserAgent({ home: os.homedir(), readdir: (d) => fs.readdirSync(d), realpath: (p) => fs.realpathSync(p) });
      if (ua === null && cliUaCache?.ua !== null) log("resets: Claude Code CLI not found, usage polls carry no reset data");
      cliUaCache = { at: Date.now(), ua };
    }
    return cliUaCache.ua;
  }

  function store(id: string, ts: number, status: CedarEmber): void {
    if (!enabled()) return;
    const entry: ResetsEntry = { ts, status };
    byAccount.set(id, entry);
    const file = resetsFilePath(MONITOR_DIR, id);
    try {
      if (file) deps.save(file, resetsFileText(entry));
    } catch (e) {
      log(`resets: could not save acct ${id.slice(0, 8)}: ${String(e)}`);
    }
    const kinds = summarize(status, Date.now()).map((k) => `${k.kind}=${k.count}${k.usable ? "" : " (not usable)"}`).join(" ");
    const line = `${status.eligible ? kinds || "none" : `ineligible (${status.ineligibleReason ?? "?"})`}${status.atLimit ? " · at limit" : ""}`;
    if (logged.get(id) === line) return;
    logged.set(id, line);
    log(`resets: ${emailOf(id) ?? `acct ${id.slice(0, 8)}`} ${line}`);
  }

  /** Adopt every saved reading newer than the one in memory (at the start, then other windows' polls). */
  function load(): void {
    for (const a of deps.accounts().accounts) {
      const file = resetsFilePath(MONITOR_DIR, a.id);
      let entry: ResetsEntry | null = null;
      try {
        entry = file ? parseResetsFile(fs.readFileSync(file, "utf8")) : null;
      } catch {
        entry = null; // no file yet
      }
      const cur = byAccount.get(a.id);
      if (entry && (!cur || entry.ts > cur.ts)) byAccount.set(a.id, entry);
    }
  }

  async function confirmAndClaim(id: string, email: string, kind: ResetKind, status: CedarEmber, grant: ResetGrant): Promise<void> {
    const label = KIND_LABEL[kind];
    const now = Date.now();
    const count = summarize(status, now).find((r) => r.kind === kind)?.count ?? grant.resetsLeft;
    const useBy = grant.endsAt ? ` · use by ${fmtUseBy(grant.endsAt, now)}` : "";
    const pick = await vscode.window.showWarningMessage(
      `Use a ${label} on ${email}?`,
      { modal: true, detail: `${refillText(grant)}. ${count} left${useBy}.` },
      "Use reset",
    );
    if (pick !== "Use reset") return;
    const notSent = (why: string, detail = ""): void => {
      log(`resets: claim ${email} ${grant.id} not sent: ${why}${detail}`);
      void vscode.window.showWarningMessage(`Nothing was sent for the ${label} on ${email}: ${why}.`);
    };
    const ua = cliUa();
    const creds = await deps.credentials(id);
    if (!ua || !creds.token || !creds.orgUuid) return notSent(!ua ? "Claude Code CLI not found" : !creds.token ? creds.why : "its organization is unknown");
    const slot = `${id}|${grant.id}`;
    const retry = unresolved()[slot];
    const claim = retry ?? { id: randomUUID(), at: Date.now() };
    try {
      await globalState.update(UNRESOLVED_KEY, { ...unresolved(), [slot]: claim }); // before it is sent, and again on a retry: the stored one may be gone
    } catch (e) {
      return notSent("its request id could not be saved", ` (${String(e)})`);
    }
    unanswered[slot] = claim;
    log(`resets: claim ${email} ${grant.id}${retry ? " (same request id as the unresolved try)" : ""}`);
    const out = await claimReset(creds.token, creds.orgUuid, grant.id, claim.id, ua, (url, init) => fetch(url, init));
    const result = out.ok
      ? `${out.reply.result}${out.reply.reason ? ` (${out.reply.reason})` : ""}${out.reply.cleared.length ? ` · cleared ${out.reply.cleared.join(",")}` : ""}`
      : out.kind === "invalid"
        ? `not sent: malformed ${out.field}`
        : `${out.kind}${out.httpStatus ? ` (HTTP ${out.httpStatus})` : ""}`;
    log(`resets: claim ${email} ${grant.id} -> ${result}`);
    const sent = out.ok || out.kind !== "invalid";
    if (sent && !claimUnresolved(out, !!retry)) {
      delete unanswered[slot];
      const { [slot]: _answered, ...others } = unresolved();
      void globalState.update(UNRESOLVED_KEY, others).then(undefined, (e: unknown) => log("resets: could not forget the answered claim: " + String(e)));
    }
    if (!out.ok || out.reply.result !== "reset") {
      void vscode.window.showWarningMessage(describeClaim(out, label, email, Date.now(), !!retry));
      return;
    }
    const entry = byAccount.get(id);
    const after = entry ? withResetsLeft(entry.status, grant.id, out.reply.resetsLeft ?? Math.max(0, grant.resetsLeft - 1)) : undefined;
    if (entry && after) store(id, entry.ts, after); // kept on disk too; the reading time stays the poll's
    const left = after ? summarize(after, Date.now()).find((r) => r.kind === kind)?.count ?? 0 : 0;
    vscode.window.setStatusBarMessage(`${label} used on ${email} · ${left} left`, 10_000);
    void vscode.commands.executeCommand("claudeSessionMonitor.refreshUsage"); // its polls bring the refilled limits and the resets
  }

  return {
    name: "resets",
    enabled,
    busy: () => claiming,
    start() {
      if (enabled()) load();
    },
    refresh({ now }) {
      if (!enabled() || now - lastLoad <= LOAD_EVERY_SEC) return;
      lastLoad = now;
      load();
    },
    usageRequest(token) {
      const on = enabled();
      return usageRequest(token, on, on ? cliUa() : null);
    },
    store,
    payload(cards) {
      const now = Date.now();
      const accounts: ResetsPayload["accounts"] = [];
      for (const c of cards) {
        if (c.provider !== "claude") continue;
        const id = c.accountId ?? deps.accounts().activeId; // the single "Claude" card is the active login
        const email = emailOf(id);
        if (!id || !email) continue;
        accounts.push({ id, name: c.hdr?.name ?? c.label.replace(/^Claude · /, ""), email, active: c.active, ...accountView(byAccount.get(id), deps.usageFail(id), now) });
      }
      return {
        total: resetsTotal(accounts.map((a) => byAccount.get(a.id)), now),
        ...(cliUa() === null ? { cliMissing: true } : {}),
        accounts,
        done,
      };
    },
    async use(key, clickedAt) {
      const sep = key.lastIndexOf("|");
      const id = key.slice(0, sep);
      const kind = RESET_KINDS.find((k) => k === key.slice(sep + 1));
      const email = emailOf(id);
      const status = byAccount.get(id)?.status;
      const grant = status && kind ? pickGrant(status, kind, Date.now()) : null;
      if (claiming) {
        vscode.window.setStatusBarMessage("Limit resets: another reset is being used", 5000);
      } else if (!enabled() || !kind || !email || !status || !grant) {
        void vscode.window.showInformationMessage(`No usable ${kind ? KIND_LABEL[kind] : "reset"}${email ? ` on ${email}` : ""} right now.`);
      } else if (deps.mayClaim()) {
        claiming = true;
        try {
          await confirmAndClaim(id, email, kind, status, grant);
        } catch (e) {
          log("resets: claim error " + String(e));
        } finally {
          claiming = false;
        }
      }
      done = { at: typeof clickedAt === "number" ? clickedAt : Date.now() };
      deps.changed();
    },
  };
}
