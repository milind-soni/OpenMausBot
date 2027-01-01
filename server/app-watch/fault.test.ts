// Breaks each write of the state and each message in turn, and counts what the person was told.
import { writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

import { OwnedFile } from "../atomic.ts";
import { world, type Mail, type World } from "./testing/world.ts";

type Broken = { step: number; when: "before" | "after"; how: "fails" | "stops"; second: "fast" | "slow" };

let w: World;
afterEach(() => w.end());

/** Two bots get one mail each. Returns whether the step was reached, and how often each mail was told. */
async function run({ step, when, how, second }: Broken) {
  w = world();
  w.watcher("ann", "ca_1");
  w.watcher("ben", "ca_2");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let steps = 0;
  /** The state files of the servers so far, and of those that stopped. */
  const files = new Set<OwnedFile>(), stopped = new Set<OwnedFile>();
  function broken<T>(work: () => T): T {
    steps += 1;
    if (steps !== step) return work();
    if (how === "stops") files.forEach((file) => stopped.add(file));
    if (when === "after") work();
    throw new Error(`step ${step} broke`);
  }
  const { appendMessage } = w.store;
  vi.spyOn(OwnedFile.prototype, "write").mockImplementation(function (this: OwnedFile, text) {
    if (stopped.has(this)) throw new Error("this server has stopped");
    files.add(this);
    // Without the real one's wait for the disk, which would make this take many times as long.
    return broken(() => { writeFileSync(this.path, text); return true; });
  });
  w.store.appendMessage = (threadId, message) => broken(() => appendMessage(threadId, message));

  let release = () => {};
  if (second === "slow") w.onCall = (kind, botId) => (botId === "ben" && kind === "decide" ? new Promise<void>((done) => { release = done; }) : undefined);
  let waiting: [Mail, string][] = [[w.mail("For ann", {}, "ca_1"), "ca_1"], [w.mail("For ben", {}, "ca_2"), "ca_2"]];
  for (let minute = 0; minute < 4; minute += 1) {
    if (stopped.size && stopped.size === files.size) w.restart();
    // The service offers an event again when it was not taken.
    waiting = waiting.filter(([mail, accountId]) => { try { w.event(mail, { accountId }); return false; } catch { return true; } });
    await w.seconds(60);
    release();
    await w.settle();
    void w.engine.tick();
    await w.settle();
  }
  const told = (threadId: string, subject: string) => w.said(threadId).filter((said) => said.includes(subject)).length;
  return { reached: steps >= step, told: [told("ann-main", "For ann"), told("ben-main", "For ben")], left: w.engine.state.get().items.length };
}

it.each((["before", "after"] as const).flatMap((when) => (["fails", "stops"] as const).flatMap((how) => (["fast", "slow"] as const).map((second) => ({ when, how, second })))))(
  "tells each of two bots' mails once, whichever step breaks: $when it is done, the server $how, the second bot is $second", async (kind) => {
    let step = 1;
    for (; ; step += 1) {
      const { reached, ...outcome } = await run({ ...kind, step });
      expect({ step, ...outcome }).toEqual({ step, told: [1, 1], left: 0 });
      if (!reached) break;
      w.end();
    }
    expect(step).toBeGreaterThan(10);
  });
