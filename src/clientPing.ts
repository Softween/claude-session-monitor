/**
 * clientPing.ts - whether an editor window is still behind this extension host. When a remote connection is lost for
 * good, VS Code opens the window again with a new host and keeps the old one for hours, for a client that never comes
 * back. That one still lists the tabs it had, so it must not report them. A command the editor has to answer tells the
 * two apart: there it stays without an answer. No vscode import.
 */
const ANSWER_MS = 30_000; // longer than a short stall of the connection
const ASK_EVERY_MS = 10_000;

export class ClientPing {
  private askedMs?: number;
  private answeredMs = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly ask: () => PromiseLike<unknown>,
    private readonly now: () => number = Date.now,
  ) {}

  /** False while the editor has owed an answer for ANSWER_MS; asks again in passing. */
  attached(): boolean {
    const now = this.now();
    if (this.askedMs !== undefined) return now - this.askedMs < ANSWER_MS;
    if (now - this.answeredMs < ASK_EVERY_MS) return true;
    this.askedMs = now;
    const answered = (): void => {
      this.askedMs = undefined;
      this.answeredMs = this.now();
    };
    void Promise.resolve(this.ask()).then(answered, answered); // a refusal is an answer too
    return true;
  }
}
