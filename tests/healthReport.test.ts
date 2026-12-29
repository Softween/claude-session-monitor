import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("os", async (orig) => {
  const real = await orig<typeof import("os")>();
  return { ...real, homedir: () => real.tmpdir() + "/csm-health-report-test-home" };
});
vi.mock("vscode", () => ({}));

import { HEALTH_DIR, healthReport } from "../src/features/healthReport";
import { DurationRing } from "../src/health";
import type { Kernel } from "../src/kernel/features";
import { stageGuard } from "../src/safeStage";

const HOME = os.homedir(); // the mock's

function build(win: string, tabs: string[], attached = () => true) {
  const subscriptions: Array<{ dispose(): void }> = [];
  const kernel = {
    ctx: { subscriptions },
    host: { win, version: "1.0.0" },
    config: { claudeEnabled: () => true, codexEnabled: () => false, dailyReload: () => false },
    allowed: () => true,
    log: () => {},
  } as unknown as Kernel;
  const report = healthReport(kernel, { stages: stageGuard(() => {}), times: () => new DurationRing(), switches: () => ({}), guardArmed: () => false, holds: () => undefined, openTabs: () => tabs, attached, checkRows: async () => ({ rows: 0, byName: 0, lost: [], clicks: { right: 0, wrong: 0 } }) });
  return { report, file: path.join(HEALTH_DIR, `${win}.json`), close: () => subscriptions.forEach((s) => s.dispose()) };
}

afterEach(() => fs.rmSync(HOME, { recursive: true, force: true }));

it("the health file is there from start() until the window closes: nothing written before, nothing left or written after", () => {
  const { report, file, close } = build("00112233445566aa", []);
  report.write();
  expect(fs.existsSync(file)).toBe(false);
  report.start();
  report.write();
  expect(JSON.parse(fs.readFileSync(file, "utf8")).features).toMatchObject({ sessions: "ok", limits: "ok", dailyReload: "disabled" });
  close();
  expect(fs.existsSync(file)).toBe(false);
  report.write(); // a remote command or a refresh that ends late
  expect(fs.existsSync(file)).toBe(false);
});

it("the tabs open elsewhere are those of the other windows, never this one's", () => {
  const here = build("00112233445566aa", ["mine"]);
  const other = build("ffeeddccbbaa9988", ["theirs"]);
  for (const { report } of [here, other]) {
    report.start();
    report.write();
  }
  expect([...here.report.openElsewhere()]).toEqual(["theirs"]);
  expect([...other.report.openElsewhere()]).toEqual(["mine"]);
});

it("a host whose editor is gone reports nothing more", () => {
  let editor = true;
  const { report, file } = build("00112233445566aa", ["mine"], () => editor);
  report.start();
  report.write();
  fs.rmSync(file);
  editor = false;
  report.write();
  expect(fs.existsSync(file)).toBe(false);
});
