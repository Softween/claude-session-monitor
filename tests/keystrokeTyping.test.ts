import { describe, expect, it } from "vitest";
import {
  CHUNK_CHARS,
  FOCUS_POLL_MS,
  PROMPT_INPUT,
  PROMPT_WAIT_MS,
  TREE_WAIT_MS,
  chunkText,
  focusSkip,
  isPromptInput,
  nothingTyped,
  typeIntoPrompt,
  type FocusRead,
  type FocusedElement,
  type KeystrokeDeps,
  type TypeTarget,
} from "../src/keystrokeTyping";

const VS = "com.microsoft.VSCode";
const PROMPT: FocusedElement = { app: VS, role: "AXTextArea", description: "Message input" };
const TERMINAL: FocusedElement = { app: VS, role: "AXTextArea", description: "Terminal 1, zsh" };
const EDITOR: FocusedElement = { app: VS, role: "AXTextArea", description: "Editor content" };
const OTHER_APP: FocusedElement = { app: "com.apple.Terminal", role: "", description: "" };
/** VS Code in front without its accessibility tree: the focus read names no element. */
const NO_ELEMENT: FocusedElement = { app: VS, role: "", description: "" };

/**
 * Fake osascript runs: `focus(n, ms)` answers the n-th focus read (1-based) at `ms` on the fake clock, which only
 * `sleep` and `readMs` (the time one focus read takes) move; every call is logged in order. `tree: false`: VS Code
 * cannot be asked for its accessibility tree.
 */
function fake(
  focus: (n: number, ms: number) => FocusedElement | FocusRead,
  opts: { tree?: boolean; readMs?: number } = {},
): { deps: KeystrokeDeps; calls: string[] } {
  const calls: string[] = [];
  let reads = 0;
  let clock = 0;
  const deps: KeystrokeDeps = {
    readFocus: async () => {
      reads++;
      calls.push("focus");
      clock += opts.readMs ?? 0;
      const f = focus(reads, clock);
      return "ok" in f ? f : { ok: true, focus: f };
    },
    requestTree: async () => {
      calls.push("request tree");
      if (opts.tree === false) return undefined;
      return async () => {
        calls.push("withdraw tree");
      };
    },
    keystroke: async (text) => {
      calls.push(`type ${text}`);
      return { ok: true };
    },
    pressReturn: async () => {
      calls.push("return");
      return { ok: true };
    },
    sleep: async (ms) => {
      calls.push(`sleep ${ms}`);
      clock += ms;
    },
    now: () => clock,
  };
  return { deps, calls };
}

const count = (calls: string[], call: string): number => calls.filter((c) => c === call).length;
const typedNothing = (calls: string[]): boolean => !calls.some((c) => c.startsWith("type ") || c === "return");

const target = (over: Partial<TypeTarget> = {}): TypeTarget => ({
  submitDelayMs: 150,
  alive: () => true,
  windowFocused: () => true,
  tabActive: () => true,
  ...over,
});

describe("typeIntoPrompt", () => {
  it("types in chunks of at most 200 characters and reads the focus before every chunk and before Return", async () => {
    const text = "a".repeat(200) + "b".repeat(200) + "c".repeat(50);
    const { deps, calls } = fake(() => PROMPT);
    expect(await typeIntoPrompt(text, target(), deps)).toEqual({ ok: true });
    expect(calls).toEqual([
      "focus",
      `type ${"a".repeat(200)}`,
      "focus",
      `type ${"b".repeat(200)}`,
      "focus",
      `type ${"c".repeat(50)}`,
      "sleep 150",
      "focus",
      "return",
    ]);
  });

  it("a click into the integrated terminal mid-typing aborts: the rest of the text and Return never go out", async () => {
    const { deps, calls } = fake((n) => (n < 3 ? PROMPT : TERMINAL));
    const r = await typeIntoPrompt("x".repeat(450), target(), deps);
    expect(r).toMatchObject({ ok: false, reason: "interrupted" });
    expect(calls).toEqual(["focus", `type ${"x".repeat(200)}`, "focus", `type ${"x".repeat(200)}`, "focus"]);
    const detail = r.ok ? "" : r.detail;
    expect(detail).toContain("Terminal 1, zsh");
    expect(detail).toContain("400 of 450 characters");
  });

  it("an editor or another app taking the focus aborts the same way", async () => {
    for (const other of [EDITOR, OTHER_APP]) {
      const { deps, calls } = fake((n) => (n < 2 ? PROMPT : other));
      expect(await typeIntoPrompt("y".repeat(300), target(), deps)).toMatchObject({ ok: false, reason: "interrupted" });
      expect(calls).toEqual(["focus", `type ${"y".repeat(200)}`, "focus"]);
    }
  });

  it("a focus change right before Return leaves the typed text unsent and reports a failure", async () => {
    const { deps, calls } = fake((n) => (n < 2 ? PROMPT : TERMINAL));
    expect(await typeIntoPrompt("resume", target(), deps)).toMatchObject({ ok: false, reason: "interrupted" });
    expect(calls).toEqual(["focus", "type resume", "sleep 150", "focus"]);
  });

  it("types nothing when the prompt input lacks the focus at the start", async () => {
    const cases: Array<[FocusedElement, string]> = [
      [TERMINAL, "not-prompt"],
      [EDITOR, "not-prompt"],
      [OTHER_APP, "not-frontmost"],
    ];
    for (const [focus, reason] of cases) {
      const { deps, calls } = fake(() => focus);
      expect(await typeIntoPrompt("hello", target(), deps)).toMatchObject({ ok: false, reason });
      expect(calls).toEqual(["focus"]);
    }
  });

  it("re-checks the window focus and the session's tab before every chunk", async () => {
    let tabChecks = 0;
    const first = fake(() => PROMPT);
    const r = await typeIntoPrompt("z".repeat(250), target({ tabActive: () => ++tabChecks < 2 }), first.deps);
    expect(r).toMatchObject({ ok: false, reason: "interrupted" });
    expect(first.calls).toEqual(["focus", `type ${"z".repeat(200)}`, "focus"]);

    const second = fake(() => PROMPT);
    expect(await typeIntoPrompt("hi", target({ windowFocused: () => false }), second.deps)).toMatchObject({
      ok: false,
      reason: "not-frontmost",
    });
    expect(second.calls).toEqual(["focus"]);
  });

  it("a stop before the first chunk types nothing", async () => {
    const { deps, calls } = fake(() => PROMPT);
    expect(await typeIntoPrompt("hi", target({ alive: () => false }), deps)).toMatchObject({ ok: false, reason: "aborted" });
    expect(calls).toEqual([]);
  });

  it("a focus read macOS refuses is an accessibility failure with nothing typed", async () => {
    const { deps, calls } = fake(() => ({
      ok: false,
      err: "System Events got an error: osascript is not allowed assistive access. (-25211)",
    }));
    expect(await typeIntoPrompt("hi", target(), deps)).toMatchObject({ ok: false, reason: "accessibility" });
    expect(calls).toEqual(["focus"]);
  });

  it("a failed keystroke is final, and a keystroke run that finds another app in front stops before Return", async () => {
    const failing = fake(() => PROMPT);
    failing.deps.keystroke = async () => ({ ok: false, err: "execution error" });
    expect(await typeIntoPrompt("hi", target(), failing.deps)).toMatchObject({ ok: false, reason: "keystroke" });

    const late = fake(() => PROMPT);
    let runs = 0;
    late.deps.keystroke = async (text) => {
      late.calls.push(`type ${text}`);
      return ++runs < 2 ? { ok: true } : { ok: false, notFrontmost: true, err: "frontmost app is not VS Code" };
    };
    expect(await typeIntoPrompt("q".repeat(260), target(), late.deps)).toMatchObject({ ok: false, reason: "interrupted" });
    expect(late.calls).not.toContain("return");
  });
});

describe("chunkText", () => {
  it("never splits a character outside the BMP across two chunks", () => {
    const text = "😀".repeat(250);
    const parts = chunkText(text);
    expect(parts.map((p) => Array.from(p).length)).toEqual([200, 50]);
    expect(parts.join("")).toBe(text);
    expect(parts.every((p) => !/[\uD800-\uDBFF]$/.test(p))).toBe(true);
  });

  it("cuts at CHUNK_CHARS (200) characters", () => {
    expect(CHUNK_CHARS).toBe(200);
    expect(chunkText("")).toEqual([]);
    expect(chunkText("k".repeat(401)).map((p) => p.length)).toEqual([200, 200, 1]);
  });
});

describe("the Claude Code prompt input", () => {
  it("is identified by its accessibility role and description", () => {
    expect(PROMPT_INPUT).toEqual({ role: "AXTextArea", description: "Message input" });
    expect(isPromptInput(PROMPT)).toBe(true);
    expect(isPromptInput(TERMINAL)).toBe(false);
    expect(isPromptInput(EDITOR)).toBe(false);
    expect(isPromptInput({ ...PROMPT, role: "AXGroup" })).toBe(false);
  });
});

describe("nothingTyped", () => {
  it("lets the remote path try its next delivery only when nothing was typed", () => {
    for (const reason of ["aborted", "not-frontmost", "tab-mismatch", "not-prompt", "accessibility"] as const) {
      expect(nothingTyped(reason)).toBe(true);
    }
    expect(nothingTyped("interrupted")).toBe(false);
    expect(nothingTyped("keystroke")).toBe(false);
  });
});

describe("focusSkip", () => {
  it("is true only when nothing was typed because the keyboard focus was elsewhere", () => {
    for (const reason of ["not-prompt", "not-frontmost", "tab-mismatch"] as const) expect(focusSkip(reason)).toBe(true);
    for (const reason of ["aborted", "accessibility", "keystroke", "interrupted"] as const) expect(focusSkip(reason)).toBe(false);
  });
});

describe("the refocus step", () => {
  /** A target whose refocus step is logged into `calls` and answers with `refused` (undefined: it ran). */
  const refocusing = (calls: string[], refused?: string) =>
    target({
      refocus: async () => {
        calls.push("refocus");
        return refused;
      },
    });

  it("is not tried while the prompt input already has the focus", async () => {
    const { deps, calls } = fake(() => PROMPT);
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toEqual({ ok: true });
    expect(calls).toEqual(["focus", "type resume", "sleep 150", "focus", "return"]);
  });

  it("runs once when the first check finds the focus elsewhere; typing follows once the prompt input has it", async () => {
    const { deps, calls } = fake((n) => (n === 1 ? EDITOR : PROMPT));
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toEqual({ ok: true, refocused: true });
    expect(calls).toEqual(["focus", "refocus", "focus", "type resume", "sleep 150", "focus", "return"]);
  });

  it("when it may not run, nothing is typed and the result says why", async () => {
    const { deps, calls } = fake(() => EDITOR);
    const r = await typeIntoPrompt("resume", refocusing(calls, "claude-vscode.focus not run: a text editor is active"), deps);
    expect(r).toMatchObject({ ok: false, reason: "not-prompt" });
    expect(r.ok ? "" : r.detail).toContain("Editor content");
    expect(r.ok ? "" : r.detail).toContain("; claude-vscode.focus not run: a text editor is active");
    expect(r.refocused).toBeUndefined();
    expect(calls).toEqual(["focus", "refocus"]);
  });

  it("when the focus is still elsewhere PROMPT_WAIT_MS after it, nothing is typed", async () => {
    const { deps, calls } = fake(() => TERMINAL);
    const r = await typeIntoPrompt("resume", refocusing(calls), deps);
    expect(r).toMatchObject({ ok: false, reason: "not-prompt", refocused: true });
    expect(calls.slice(0, 5)).toEqual(["focus", "refocus", "focus", `sleep ${FOCUS_POLL_MS}`, "focus"]);
    expect(count(calls, "refocus")).toBe(1);
    expect(count(calls, `sleep ${FOCUS_POLL_MS}`) * FOCUS_POLL_MS).toBe(PROMPT_WAIT_MS);
    expect(typedNothing(calls)).toBe(true);
    expect(calls).not.toContain("request tree"); // the read named an element: the tree is there
  });

  it("the prompt input getting the focus a while after it is typed into", async () => {
    let refocusedAt: number | undefined;
    const { deps, calls } = fake((_n, ms) => {
      if (calls.includes("refocus")) refocusedAt ??= ms;
      return refocusedAt !== undefined && ms - refocusedAt >= 1_500 ? PROMPT : EDITOR;
    });
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toEqual({ ok: true, refocused: true });
    expect(count(calls, "refocus")).toBe(1);
    expect(calls.slice(-4)).toEqual(["type resume", "sleep 150", "focus", "return"]);
  });

  it("only the first check may run it: a click elsewhere later stops typing as before", async () => {
    const { deps, calls } = fake((n) => (n === 1 ? PROMPT : TERMINAL));
    const r = await typeIntoPrompt("x".repeat(250), refocusing(calls), deps);
    expect(r).toMatchObject({ ok: false, reason: "interrupted" });
    expect(calls).toEqual(["focus", `type ${"x".repeat(200)}`, "focus"]);
  });
});

describe("the wait for VS Code's accessibility tree", () => {
  const refocusing = (calls: string[]) =>
    target({
      refocus: async () => {
        calls.push("refocus");
        return undefined;
      },
    });

  it("a focus read that names no element asks for the tree; the prompt input showing as focused only seconds later is typed into", async () => {
    const { deps, calls } = fake((_n, ms) => (ms < 3_000 ? NO_ELEMENT : PROMPT));
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toEqual({ ok: true, treeRequested: true });
    expect(calls.slice(0, 4)).toEqual(["focus", "request tree", "focus", `sleep ${FOCUS_POLL_MS}`]);
    expect(count(calls, "request tree")).toBe(1);
    expect(calls).not.toContain("refocus");
    expect(calls.slice(-5)).toEqual(["type resume", "sleep 150", "focus", "return", "withdraw tree"]);
  });

  it("a focus that never arrives is given up after TREE_WAIT_MS, the refocus step and PROMPT_WAIT_MS, with nothing typed and the request withdrawn", async () => {
    const { deps, calls } = fake(() => NO_ELEMENT);
    const r = await typeIntoPrompt("resume", refocusing(calls), deps);
    expect(r).toMatchObject({ ok: false, reason: "not-prompt", treeRequested: true, refocused: true });
    expect(r.ok ? "" : r.detail).toContain("no element");
    expect(typedNothing(calls)).toBe(true);
    const refocusAt = calls.indexOf("refocus");
    expect(count(calls.slice(0, refocusAt), `sleep ${FOCUS_POLL_MS}`) * FOCUS_POLL_MS).toBe(TREE_WAIT_MS);
    expect(count(calls.slice(refocusAt), `sleep ${FOCUS_POLL_MS}`) * FOCUS_POLL_MS).toBe(PROMPT_WAIT_MS);
    expect(count(calls, "request tree")).toBe(1);
    expect(calls[calls.length - 1]).toBe("withdraw tree");
  });

  it("the waits are bounded by the clock, not by a number of reads: slow focus reads end them after fewer reads", async () => {
    const { deps, calls } = fake(() => NO_ELEMENT, { readMs: 2_000 });
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toMatchObject({ ok: false, reason: "not-prompt" });
    expect(count(calls, "focus")).toBeLessThanOrEqual(8);
  });

  it("the tree showing another element as focused ends that wait: the refocus step runs and typing follows once the prompt input has the focus", async () => {
    const { deps, calls } = fake((_n, ms) => (ms < 2_500 ? NO_ELEMENT : calls.includes("refocus") ? PROMPT : EDITOR));
    expect(await typeIntoPrompt("resume", refocusing(calls), deps)).toEqual({ ok: true, treeRequested: true, refocused: true });
    expect(count(calls.slice(0, calls.indexOf("refocus")), `sleep ${FOCUS_POLL_MS}`) * FOCUS_POLL_MS).toBeLessThan(TREE_WAIT_MS);
    expect(calls.slice(-5)).toEqual(["type resume", "sleep 150", "focus", "return", "withdraw tree"]);
  });

  it("another app in front, another tab or a stop ends the wait at once with nothing typed", async () => {
    const other = fake((n) => (n < 4 ? NO_ELEMENT : OTHER_APP));
    expect(await typeIntoPrompt("resume", refocusing(other.calls), other.deps)).toMatchObject({ ok: false, reason: "not-frontmost", treeRequested: true });
    expect(count(other.calls, "focus")).toBe(4);
    expect(typedNothing(other.calls)).toBe(true);
    expect(other.calls).not.toContain("refocus");
    expect(other.calls[other.calls.length - 1]).toBe("withdraw tree");

    let tabChecks = 0;
    const tab = fake(() => NO_ELEMENT);
    const moved = await typeIntoPrompt("resume", { ...refocusing(tab.calls), tabActive: () => ++tabChecks < 3 }, tab.deps);
    expect(moved).toMatchObject({ ok: false, reason: "tab-mismatch" });
    expect(count(tab.calls, "focus")).toBe(3);
    expect(typedNothing(tab.calls)).toBe(true);

    const stopped = fake(() => NO_ELEMENT);
    const alive = (): boolean => count(stopped.calls, "focus") < 3;
    expect(await typeIntoPrompt("resume", { ...refocusing(stopped.calls), alive }, stopped.deps)).toMatchObject({ ok: false, reason: "aborted" });
    expect(typedNothing(stopped.calls)).toBe(true);
    expect(stopped.calls[stopped.calls.length - 1]).toBe("withdraw tree");
  });

  it("when VS Code cannot be asked, the wait for the tree is skipped and nothing is withdrawn", async () => {
    const { deps, calls } = fake(() => NO_ELEMENT, { tree: false });
    const r = await typeIntoPrompt("resume", refocusing(calls), deps);
    expect(r).toMatchObject({ ok: false, reason: "not-prompt", refocused: true });
    expect(r.treeRequested).toBeUndefined();
    expect(calls.slice(0, 4)).toEqual(["focus", "request tree", "refocus", "focus"]);
    expect(calls).not.toContain("withdraw tree");
  });

  it("is not asked for while a focus read names an element, and only the first check waits", async () => {
    const elsewhere = fake(() => EDITOR);
    expect(await typeIntoPrompt("resume", target(), elsewhere.deps)).toMatchObject({ ok: false, reason: "not-prompt" });
    expect(elsewhere.calls).toEqual(["focus"]);

    const later = fake((n) => (n === 1 ? PROMPT : NO_ELEMENT));
    expect(await typeIntoPrompt("x".repeat(250), refocusing(later.calls), later.deps)).toMatchObject({ ok: false, reason: "interrupted" });
    expect(later.calls).toEqual(["focus", `type ${"x".repeat(200)}`, "focus"]);
  });
});
