/**
 * codexAccounts.ts - which ChatGPT account each Codex session runs on. The first
 * row of a session's record names the user who created it, and Codex resumes a
 * session only on that account ("This thread was created with a different ChatGPT
 * account or workspace"), so it holds whatever login is active now. The workspace
 * id does not tell accounts apart: two logins can share one. The logins on this
 * computer give the user's email. A record without a creator (a conversation
 * imported from Claude Code) or a session without a record has no known account,
 * and none is guessed from the active login. No vscode import.
 */
import * as fs from "fs";
import * as path from "path";
import { HOME } from "./core";
import { codexLogin } from "./providers/codex";
import type { SessionView } from "./providers/types";

const LOGINS_EVERY_MS = 10_000;
const HEAD_BYTES = 256 * 1024; // the first row carries the instructions too (about 20 KB)

/** The creator's user id in a record's first row; null when it names none, undefined while the row cannot be read yet. */
async function creatorOf(file: string): Promise<string | null | undefined> {
  const handle = await fs.promises.open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const end = buffer.subarray(0, bytesRead).indexOf("\n");
    if (end < 0) return bytesRead < HEAD_BYTES ? undefined : null;
    const row = JSON.parse(buffer.toString("utf8", 0, end)) as { type?: unknown; payload?: { creator_user_id?: unknown } } | null;
    const id = row?.type === "session_meta" ? row.payload?.creator_user_id : undefined;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export class CodexAccounts {
  private readonly creators = new Map<string, string | null>(); // by record path: the first row of a record never changes
  private readonly emails = new Map<string, string>(); // by user id; a login that is gone keeps its name
  private loginsMs = -Infinity;

  constructor(private readonly root = HOME) {}

  /** The account email of each of these sessions that has a known one. `homes`: CODEX_HOMEs besides ~/.codex and ~/.codex-*. */
  async read(
    views: ReadonlyArray<Pick<SessionView, "sessionId" | "transcriptPath">>,
    homes: readonly string[],
    nowMs: number,
  ): Promise<ReadonlyMap<string, string>> {
    const [found] = await Promise.all([Promise.all(views.map((v) => this.creator(v.transcriptPath))), this.readLogins(homes, nowMs)]);
    return new Map(
      views.flatMap((v, i) => {
        const email = this.emails.get(found[i] ?? "");
        return email ? [[v.sessionId, email] as const] : [];
      }),
    );
  }

  private async creator(file: string | undefined): Promise<string | null | undefined> {
    if (!file) return undefined;
    const known = this.creators.get(file);
    if (known !== undefined) return known;
    const id = await creatorOf(file);
    if (id !== undefined) this.creators.set(file, id);
    return id;
  }

  private async readLogins(homes: readonly string[], nowMs: number): Promise<void> {
    if (nowMs - this.loginsMs < LOGINS_EVERY_MS) return;
    this.loginsMs = nowMs;
    const names = await fs.promises.readdir(this.root).catch(() => [] as string[]);
    const own = names.filter((n) => n === ".codex" || n.startsWith(".codex-")).map((n) => path.join(this.root, n));
    for (const home of new Set([...own, ...homes])) {
      const { userId, email } = codexLogin(home);
      if (userId && email) this.emails.set(userId, email);
    }
  }
}
