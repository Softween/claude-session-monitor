import { beforeEach, describe, expect, it, vi } from "vitest";

const ps = vi.hoisted(() => ({ calls: [] as string[][], answers: [] as string[] }));
vi.mock("child_process", async (orig) => ({
  ...(await orig<typeof import("child_process")>()),
  execFile: (_file: string, args: string[], _options: unknown, done: (error: null, out: string) => void) => {
    ps.calls.push(args);
    done(null, ps.answers.shift() ?? "");
  },
}));

import { resourcesFeature } from "../src/features/resources";
import { sshHost, sshHosts } from "../src/sshHost";

describe("sshHost", () => {
  it.each([
    ["ssh rack make", "rack"],
    ["/usr/bin/ssh -T -o BatchMode=yes -oConnectTimeout=5 ann@rack zsh -lc 'ssh desk'", "rack"],
    ["ssh -tt -p 2222 -i ~/.ssh/key -4 rack", "rack"],
    ["ssh -p2222 rack uptime", "rack"],
    ["ssh -o ControlMaster=auto -o ControlPath=/Users/ann/.ssh/borrow-%C rack exec /bin/zsh -lc '...'", "rack"],
    ["/usr/bin/ssh -o BatchMode=yes -W desk.local:22 rack", undefined], // a jump
    ["ssh -fN -L 127.0.0.1:5039:127.0.0.1:5037 rack", undefined], // a tunnel
    ["ssh -O check rack", undefined],
    ["ssh -o BatchMode=yes", undefined],
    ["ssh", undefined],
  ])("%s", (command, host) => expect(sshHost(command)).toBe(host));

  it("leaves out what only just started, and lines that are none", () => {
    const out = "  11 00:09 ssh rack true\n  12 00:10 ssh rack make\n  13 01:00:05 ssh desk make\n  14 02-07:40:31 ssh old make\nps: junk\n";
    expect([...sshHosts(out)]).toEqual([[12, "rack"], [13, "desk"], [14, "old"]]);
  });
});

describe("the Macs a session's commands work on", () => {
  const kernel = { host: { configuration: () => ({ get: (_key: string, fallback: unknown) => fallback }) } } as never;
  const view = (pid: number) => ({ pid }) as never;
  const names = new Map([["rack", "Rack"], ["desk", "Desk"]]);
  const table = " 100 1 1.0 1024 claude\n 101 100 1.0 1024 zsh\n 102 101 1.0 1024 python3\n 103 102 0.0 1024 ssh\n 104 101 0.0 1024 ssh\n 105 101 0.0 1024 ssh\n 200 1 1.0 1024 claude\n 300 1 0.0 1024 ssh\n";
  beforeEach(() => void (ps.calls = []));

  it("by the ssh processes under it, each Mac once, no other host", () => {
    ps.answers = [table, "103 05:00 ssh rack make\n104 05:00 ssh rack make\n105 05:00 ssh git@github.com git-upload-pack x\n"];
    const drawn = vi.fn();
    const feature = resourcesFeature(kernel, drawn);
    feature.refresh({ now: 1000, allViews: [view(100), view(200)], peer: { names } });
    expect(ps.calls[1].at(-1)).toBe("103,104,105"); // 300 belongs to no session
    expect(feature.fresh(view(100))).toMatchObject({ cpu: 3, macs: ["rack"] });
    expect(feature.fresh(view(200))?.macs).toEqual([]);
    expect(drawn).toHaveBeenCalledTimes(1);
    ps.answers = [table.replace(/^ 10[345].*\n/gm, "")];
    feature.refresh({ now: 1010, allViews: [view(100)], peer: { names } });
    expect(feature.fresh(view(100))?.macs).toEqual([]); // the command ended
  });

  it("asks nothing more while no other Mac is known", () => {
    ps.answers = [table];
    const feature = resourcesFeature(kernel, () => {});
    feature.refresh({ now: 1000, allViews: [view(100)], peer: null });
    expect(ps.calls).toHaveLength(1);
    expect(feature.fresh(view(100))?.macs).toEqual([]);
  });
});
