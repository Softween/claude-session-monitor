/**
 * sshHost.ts - on which other computers a session's commands work. A session stays on its Mac and hands a heavy
 * command to another one over ssh (`borrow` does it, and so does a plain `ssh rack make`): the ssh process under
 * the session names that computer, nothing else here does. No vscode import.
 */
const TAKES_VALUE = "BbcDEeFIiJLlmOoPpQRSWw"; // options of ssh followed by a value (man ssh)
const NO_WORK = "NOQW"; // a tunnel alone, a word to a running connection, a question about ssh itself, a jump to a third computer

/** The host an `ssh` command line runs something on, without the user; undefined when it runs nothing there. */
export function sshHost(command: string): string | undefined {
  const words = command.trim().split(/\s+/);
  for (let i = 1; i < words.length; i++) {
    if (!words[i].startsWith("-")) return words[i].replace(/^.*@/, "");
    for (let k = 1; k < words[i].length; k++) {
      if (NO_WORK.includes(words[i][k])) return undefined;
      if (!TAKES_VALUE.includes(words[i][k])) continue;
      if (k === words[i].length - 1) i++; // the value is the next word
      break;
    }
  }
  return undefined;
}

const BRIEF = /^(00:)?00:0\d$/; // `ps` etime below 10 s: a look at the other computer, no work there

/** The hosts by pid in the output of `ps -ww -o pid=,etime=,command=` for ssh processes, without those that only just started. */
export function sshHosts(stdout: string): Map<number, string> {
  const hosts = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const [, pid, etime, command] = line.match(/^\s*(\d+)\s+(\S+)\s+(.+)$/) ?? [];
    const host = command && !BRIEF.test(etime) ? sshHost(command) : undefined;
    if (host) hosts.set(Number(pid), host);
  }
  return hosts;
}
