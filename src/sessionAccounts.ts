/**
 * sessionAccounts.ts - which Claude account each session runs on. In order:
 *   1. the pin of its running process: claude-switch starts a tab on one
 *      account's login and writes `pinned/<pid>.json`,
 *   2. its home account there (`home/<session>.json`), on which it resumes,
 *   3. the newest `session-owner` row of its transcript (Claude Code 2.1.346+).
 * A pinned process writes no session-owner row, so the row of an earlier run may
 * name another account: it comes last. Without any of them the account is
 * unknown and not guessed from the active login. Only account ids are read,
 * never a token. No vscode import.
 */
import * as fs from "fs";
import * as path from "path";
import { HOME } from "./core";

export const OWNER_DIR = path.join(HOME, ".claude", "state", "owner-auth");

const READ_EVERY_MS = 10_000;
const SESSION_ID = /^[\w-]+$/; // it becomes a file name

type Raw = Record<string, unknown>;

async function readObject(file: string): Promise<Raw | undefined> {
  try {
    const x: unknown = JSON.parse(await fs.promises.readFile(file, "utf8"));
    return x && typeof x === "object" ? (x as Raw) : undefined;
  } catch {
    return undefined; // gone with its process, or half written: the next read has it
  }
}

export class SessionAccounts {
  private bySession = new Map<string, string>();
  private readMs = -Infinity;

  constructor(private readonly dir = OWNER_DIR) {}

  /** The account ids of these sessions that claude-switch recorded, read at most every 10 s. */
  async read(sessionIds: readonly string[], nowMs: number): Promise<ReadonlyMap<string, string>> {
    if (nowMs - this.readMs < READ_EVERY_MS) return this.bySession;
    this.readMs = nowMs;
    const [pins, homes] = await Promise.all([this.pins(), this.homes(sessionIds)]);
    this.bySession = new Map([...homes, ...pins]);
    return this.bySession;
  }

  private async pins(): Promise<Map<string, string>> {
    const dir = path.join(this.dir, "pinned");
    const names = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
    const pins = (await Promise.all(names.map((n) => readObject(path.join(dir, n))))).flatMap((p) =>
      typeof p?.sessionId === "string" && typeof p.ownerUuid === "string" ? [{ sid: p.sessionId, id: p.ownerUuid, at: Number(p.pinnedAt) || 0 }] : [],
    );
    return new Map(pins.sort((a, b) => a.at - b.at).map((p) => [p.sid, p.id])); // the newest pin of a session last, so it stays
  }

  private async homes(sessionIds: readonly string[]): Promise<Map<string, string>> {
    const found = await Promise.all(
      sessionIds
        .filter((sid) => SESSION_ID.test(sid))
        .map(async (sid) => [sid, (await readObject(path.join(this.dir, "home", `${sid}.json`)))?.accountUuid] as const),
    );
    return new Map(found.filter((e): e is [string, string] => typeof e[1] === "string"));
  }
}
