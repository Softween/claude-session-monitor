// Types text into the Claude Code prompt input with macOS System Events
// keystrokes, in chunks, and re-checks the target before every chunk and before
// Return. A click into the integrated terminal, an editor or another app while
// it types costs at most one chunk (no Return), never a command run in a shell.
// When the first check finds the keyboard focus off the prompt input it waits
// for it, for a bounded time: VS Code is asked for its accessibility tree when
// the focus read names no element, and the caller's refocus step
// (promptFocus.ts) may run once.
// No vscode import: the focus reader, the keystroke runs and the clock are
// injected, so every abort path is unit-tested.
import { execFile } from "child_process";

/** Most characters typed per keystroke run: what a click elsewhere can receive before the next check stops typing. */
export const CHUNK_CHARS = 200;

/** Bundle identifiers keystrokes may land in. */
export const VSCODE_BUNDLE_IDS = ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"];

/**
 * The Claude Code prompt input as macOS accessibility reports it. Identified on
 * the development Mac (Claude Code 2.1.327, VS Code's accessibility tree read
 * with System Events): the webview's `<div contenteditable role="textbox"
 * aria-multiline="true" aria-label="Message input">` is an AXTextArea whose
 * AXDescription is "Message input" (role description "text entry area"). Other
 * text areas differ by description: VS Code's editors have an empty one (role
 * description "editor"), the integrated terminal's input is labelled
 * "Terminal <n>, <shell>…", the permission prompt's reply box "Tell Claude what to
 * do instead".
 */
export const PROMPT_INPUT = { role: "AXTextArea", description: "Message input" } as const;

/** Pause between two focus reads while the first check waits for the prompt input. */
export const FOCUS_POLL_MS = 250;

/**
 * How long the first check waits, once VS Code was asked for its accessibility
 * tree, for a focus read that names an element. VS Code (Electron 43) keeps the
 * tree of its window contents off until an assistive app asks, so until then
 * AXFocusedUIElement is missing whatever has the focus. Electron acts on the
 * request 2 s later (it waits for such requests to settle) and every renderer
 * then builds its tree: 4.1 s in all on the development Mac with a load average
 * above 20 on 12 cores, so twice that.
 */
export const TREE_WAIT_MS = 8_000;

/**
 * How long the first check waits for the prompt input after the refocus step: a
 * tab shown after a long time in the background renders again before its input
 * takes the focus.
 */
export const PROMPT_WAIT_MS = 4_000;

/** What has the keyboard focus: the frontmost app's bundle id and, inside VS Code, the focused element. */
export interface FocusedElement {
  app: string;
  role: string;
  description: string;
}

export type FocusRead = { ok: true; focus: FocusedElement } | { ok: false; err: string };
export type KeystrokeRun = { ok: true } | { ok: false; err: string; notFrontmost?: boolean };

export interface KeystrokeDeps {
  readFocus(): Promise<FocusRead>;
  /**
   * Asks the frontmost VS Code for its accessibility tree, without which no focus
   * read names an element. Resolves how to withdraw the request, or undefined
   * when nothing was asked.
   */
  requestTree(): Promise<(() => Promise<void>) | undefined>;
  /** Types `text` (no Return) unless another app is frontmost. */
  keystroke(text: string): Promise<KeystrokeRun>;
  pressReturn(): Promise<KeystrokeRun>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface TypeTarget {
  /** Pause between the last chunk and Return: a slash command pops an autocomplete widget first. */
  submitDelayMs: number;
  /** The caller still wants it typed (a sweep not stopped, the extension not disposed). */
  alive(): boolean;
  /** This VS Code window has the OS focus. */
  windowFocused(): boolean;
  /** The session's tab is the active one. */
  tabActive(): boolean;
  /**
   * Tried once, when the first check finds the keyboard focus on something that
   * is not the prompt input: puts it there and resolves undefined, or resolves
   * why it may not run.
   */
  refocus?(): Promise<string | undefined>;
}

/**
 * Why nothing more was typed. `interrupted`: a check failed after text went out,
 * so Return was not pressed and the text sits in whatever had the focus; like a
 * failed `keystroke` it is final. Every other reason typed nothing.
 */
export type TypeFailReason = "aborted" | "not-frontmost" | "tab-mismatch" | "not-prompt" | "accessibility" | "keystroke" | "interrupted";
/** Before the first chunk, `treeRequested`: VS Code was asked for its accessibility tree; `refocused`: the target's refocus step ran. */
export type TypeResult = ({ ok: true } | { ok: false; reason: TypeFailReason; detail: string }) & { treeRequested?: true; refocused?: true };

/** True when nothing was typed, so a remote command may try its next delivery path. */
export function nothingTyped(reason: TypeFailReason): boolean {
  return reason !== "keystroke" && reason !== "interrupted";
}

/**
 * True when nothing was typed because the keyboard focus was not where typing
 * needs it: a later try may find it there.
 */
export function focusSkip(reason: TypeFailReason): boolean {
  return reason === "not-prompt" || reason === "not-frontmost" || reason === "tab-mismatch";
}

export function isPromptInput(f: FocusedElement): boolean {
  return f.role === PROMPT_INPUT.role && f.description === PROMPT_INPUT.description;
}

/** `text` cut into chunks of at most `size` characters, never inside a surrogate pair. */
export function chunkText(text: string, size = CHUNK_CHARS): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

export function isAccessibilityError(err: string): boolean {
  return /not allowed|assistive|accessibility|-1743|-25211|not permitted/i.test(err);
}

/**
 * Types `text` + Return into the Claude Code prompt input. Before every chunk
 * and before Return it reads the focused element and goes on only while the
 * caller still wants it, this window is focused, the session's tab is active,
 * VS Code is frontmost and the Claude Code prompt input has the focus. Only the
 * first check waits for the prompt input: when the focus read names no element
 * it asks VS Code for its accessibility tree and reads again for up to
 * TREE_WAIT_MS, then it may run `target.refocus` (once) and reads again for up
 * to PROMPT_WAIT_MS. Any other failed check ends the wait at once. A request
 * for the tree is withdrawn before this resolves.
 */
export async function typeIntoPrompt(text: string, target: TypeTarget, deps: KeystrokeDeps = osascriptKeystrokes): Promise<TypeResult> {
  const total = Array.from(text).length;
  let sent = 0;
  let focus: FocusedElement | undefined; // the newest focus read
  const fail = (reason: TypeFailReason, detail: string): TypeResult =>
    sent === 0
      ? { ok: false, reason, detail }
      : {
          ok: false,
          reason: reason === "keystroke" ? "keystroke" : "interrupted",
          detail: `${detail} (after ${sent} of ${total} characters; Return not pressed)`,
        };
  const check = async (): Promise<TypeResult | null> => {
    if (!target.alive()) return fail("aborted", "stopped");
    const r = await deps.readFocus();
    if (!target.alive()) return fail("aborted", "stopped");
    if (!target.windowFocused()) return fail("not-frontmost", "this VS Code window is not focused");
    if (!target.tabActive()) return fail("tab-mismatch", "the session's tab is not the active tab");
    if (!r.ok) return fail(isAccessibilityError(r.err) ? "accessibility" : "keystroke", r.err);
    if (!VSCODE_BUNDLE_IDS.includes(r.focus.app)) return fail("not-frontmost", `frontmost app is ${r.focus.app || "unknown"}`);
    focus = r.focus;
    if (!isPromptInput(r.focus)) {
      return fail("not-prompt", `the keyboard focus is on ${r.focus.role || "no element"} "${r.focus.description}", not the Claude prompt input`);
    }
    return null;
  };
  const ran = (k: KeystrokeRun): TypeResult | null => {
    if (k.ok) return null;
    if (k.notFrontmost) return fail("not-frontmost", k.err);
    return fail(sent === 0 && isAccessibilityError(k.err) ? "accessibility" : "keystroke", k.err || "keystroke failed");
  };
  const offPrompt = (r: TypeResult | null): r is Extract<TypeResult, { ok: false }> => r?.ok === false && r.reason === "not-prompt";
  /** Checks every FOCUS_POLL_MS for up to `ms`, while the only thing wrong is the focus off the prompt input and not `enough()`. */
  const poll = async (ms: number, enough: () => boolean = () => false): Promise<TypeResult | null> => {
    const until = deps.now() + ms;
    for (;;) {
      const stop = await check();
      if (!offPrompt(stop) || enough() || deps.now() >= until) return stop;
      await deps.sleep(FOCUS_POLL_MS);
    }
  };
  let first = true;
  let refocused = false;
  let withdrawTree: (() => Promise<void>) | undefined;
  const checkFirst = async (): Promise<TypeResult | null> => {
    let stop = await check();
    if (!first) return stop;
    first = false;
    if (offPrompt(stop) && focus?.role === "") {
      withdrawTree = await deps.requestTree();
      if (withdrawTree) stop = await poll(TREE_WAIT_MS, () => focus?.role !== "");
    }
    if (!target.refocus || !offPrompt(stop)) return stop;
    const refused = await target.refocus();
    if (refused !== undefined) return { ...stop, detail: `${stop.detail}; ${refused}` };
    refocused = true;
    return poll(PROMPT_WAIT_MS);
  };
  const tagged = (r: TypeResult): TypeResult => ({
    ...r,
    ...(withdrawTree ? ({ treeRequested: true } as const) : {}),
    ...(refocused ? ({ refocused: true } as const) : {}),
  });
  const withdraw = async (): Promise<void> => withdrawTree?.();
  try {
    for (const part of chunkText(text)) {
      const stop = (await checkFirst()) ?? ran(await deps.keystroke(part));
      if (stop) return tagged(stop);
      sent += Array.from(part).length;
    }
    await deps.sleep(target.submitDelayMs);
    return tagged((await checkFirst()) ?? ran(await deps.pressReturn()) ?? { ok: true });
  } finally {
    await withdraw();
  }
}

function appleStr(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

const VSCODE_APPS = `{${VSCODE_BUNDLE_IDS.map(appleStr).join(", ")}}`;

function osascript(lines: string[], timeout: number): Promise<{ ok: true; out: string } | { ok: false; err: string }> {
  return new Promise((resolve) => {
    const args: string[] = [];
    for (const l of lines) args.push("-e", l);
    execFile("osascript", args, { timeout }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, err: String(stderr || err) });
      else resolve({ ok: true, out: String(stdout ?? "").replace(/\n$/, "") });
    });
  });
}

/** One keystroke run (`keystroke "<text>"` or `key code 36`) that first checks the frontmost app. */
async function keystrokeRun(action: string, timeout: number): Promise<KeystrokeRun> {
  const r = await osascript(
    [
      'tell application "System Events"',
      "try",
      "set b to bundle identifier of first process whose frontmost is true",
      "on error",
      'set b to ""',
      "end try",
      `if b is not in ${VSCODE_APPS} then return "not-frontmost"`,
      action,
      "end tell",
      'return "typed"',
    ],
    timeout,
  );
  if (!r.ok) return { ok: false, err: r.err };
  if (r.out.trim() === "typed") return { ok: true };
  return { ok: false, notFrontmost: true, err: `frontmost app is not VS Code (${r.out.trim() || "no answer"})` };
}

/**
 * Electron's switch for assistive apps (electron_application.mm): set on the
 * app's accessibility element, it turns the accessibility tree of the window
 * contents on (2 s later) or off.
 */
const TREE_ATTRIBUTE = 'value of attribute "AXManualAccessibility"';

/** The real runs: System Events through osascript (macOS Accessibility permission for VS Code). */
export const osascriptKeystrokes: KeystrokeDeps = {
  readFocus: async () => {
    const r = await osascript(
      [
        'tell application "System Events"',
        'set b to ""',
        "try",
        "set p to first process whose frontmost is true",
        "set b to bundle identifier of p",
        "end try",
        `if b is not in ${VSCODE_APPS} then return b`,
        'set f to value of attribute "AXFocusedUIElement" of p',
        'set r to ""',
        'set d to ""',
        "try",
        'set r to (value of attribute "AXRole" of f) as text',
        "end try",
        "try",
        'set d to (value of attribute "AXDescription" of f) as text',
        "end try",
        "return b & linefeed & r & linefeed & d",
        "end tell",
      ],
      4000,
    );
    if (!r.ok) return { ok: false, err: r.err };
    const [app = "", role = "", ...rest] = r.out.split("\n");
    return { ok: true, focus: { app: app.trim(), role: role.trim(), description: rest.join("\n") } };
  },
  requestTree: async () => {
    const r = await osascript(
      [
        'tell application "System Events"',
        "set p to first process whose frontmost is true",
        `if (bundle identifier of p) is not in ${VSCODE_APPS} then return ""`,
        // Another assistive app asked for the tree its own way: its request is not ours to withdraw.
        "set taken to false",
        "try",
        'set taken to value of attribute "AXEnhancedUserInterface" of p',
        "end try",
        'if taken is true then return ""',
        `set ${TREE_ATTRIBUTE} of p to true`,
        "return (unix id of p) as text",
        "end tell",
      ],
      4000,
    );
    const pid = r.ok ? Number(r.out.trim()) : 0;
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    return async () => {
      await osascript(['tell application "System Events"', `set ${TREE_ATTRIBUTE} of (first process whose unix id is ${pid}) to false`, "end tell"], 4000);
    };
  },
  // A long chunk takes a while to type; never cut it off halfway.
  keystroke: (text) => keystrokeRun(`keystroke ${appleStr(text)}`, Math.max(8000, 4000 + text.length * 15)),
  pressReturn: () => keystrokeRun("key code 36", 8000),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};
