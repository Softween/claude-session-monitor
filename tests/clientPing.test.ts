import { expect, it } from "vitest";
import { ClientPing } from "../src/clientPing";

it("a host whose editor stops answering is no window any more, until it answers again", async () => {
  let now = 0;
  let asked = 0;
  let answer: (() => void) | undefined;
  const ping = new ClientPing(() => (asked++, new Promise<void>((resolve) => (answer = resolve))), () => now);
  expect(ping.attached()).toBe(true);
  answer!();
  await Promise.resolve();
  now = 5_000;
  expect(ping.attached()).toBe(true);
  expect(asked).toBe(1); // not on every refresh
  now = 10_000;
  expect(ping.attached()).toBe(true); // asked again, and from here on nobody answers
  now = 39_999;
  expect(ping.attached()).toBe(true);
  now = 40_000;
  expect(ping.attached()).toBe(false);
  expect(asked).toBe(2);
  answer!(); // the connection came back
  await Promise.resolve();
  expect(ping.attached()).toBe(true);
});

it("a refused question is an answer", async () => {
  let now = 0;
  const ping = new ClientPing(() => Promise.reject(new Error("no such command")), () => now);
  ping.attached();
  await Promise.resolve();
  now = 60_000;
  expect(ping.attached()).toBe(true);
});
