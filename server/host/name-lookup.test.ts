import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

class Helper extends EventEmitter {
  asked: string[] = [];
  killed = false;
  unref = () => {};
  send = (host: string) => { this.asked.push(host); };
  kill = () => { this.killed = true; this.emit("exit"); };
}
const helpers = vi.hoisted(() => ({ started: [] as unknown[], real: false, broken: undefined as "spawn throws" | "no channel" | undefined }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn: (...args: Parameters<typeof real.spawn>) => {
    if (helpers.real) return real.spawn(...args);
    if (helpers.broken === "spawn throws") throw new Error("spawn EMFILE");
    const helper = new Helper();
    if (helpers.broken === "no channel") Reflect.deleteProperty(helper, "send");
    helpers.started.push(helper);
    return helper;
  } };
});
const { lookUpName, NameLookupUnavailable } = await import("./name-lookup.ts");
const started = () => helpers.started as Helper[];
const HOME = [{ address: "127.0.0.1", family: 4 }];

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(async () => {
  if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  vi.useRealTimers();
  helpers.started.length = 0;
  helpers.real = false;
  helpers.broken = undefined;
});

it("asks one helper for every name, each once however many wait, and stops it when none has for a while", async () => {
  const wiki = [lookUpName("wiki.example.test"), lookUpName("wiki.example.test")], notes = lookUpName("notes.example.test");
  expect(started()).toHaveLength(1);
  const [helper] = started();
  expect(helper!.asked).toEqual(["wiki.example.test", "notes.example.test"]);
  helper!.emit("message", { host: "notes.example.test", addresses: HOME });
  expect(await notes, "not held up by the name before it").toEqual(HOME);
  helper!.emit("message", { host: "wiki.example.test", code: "ENOTFOUND" });
  for (const each of await Promise.allSettled(wiki)) expect(each).toMatchObject({ status: "rejected" });
  await vi.advanceTimersByTimeAsync(1_000);
  void lookUpName("wiki.example.test").catch(() => {});
  expect(started(), "still there for the next try").toHaveLength(1);
  helper!.emit("message", { host: "wiki.example.test", addresses: HOME });
  await vi.runAllTimersAsync();
  expect(helper!.killed).toBe(true);
});

it("gives up on a name nobody answers, and stops the helper that still waits for it", async () => {
  const gone = expect(lookUpName("gone.example.test")).rejects.not.toBeInstanceOf(NameLookupUnavailable);
  await vi.runAllTimersAsync();
  await gone;
  expect(started()[0]!.killed).toBe(true);
});

it("says so when the helper can't run, and starts another for the next name", async () => {
  const lost = expect(lookUpName("wiki.example.test")).rejects.toBeInstanceOf(NameLookupUnavailable);
  started()[0]!.emit("error", new Error("spawn EAGAIN"));
  await lost;
  const next = lookUpName("wiki.example.test");
  expect(started()).toHaveLength(2);
  started()[1]!.emit("message", { host: "wiki.example.test", addresses: HOME });
  expect(await next).toEqual(HOME);
});

it.each(["spawn throws", "no channel"] as const)("says so at once when the helper can't start (%s), leaves no lookup waiting, and starts another for the next name", async (broken) => {
  helpers.broken = broken;
  await expect(lookUpName("wiki.example.test")).rejects.toBeInstanceOf(NameLookupUnavailable);
  await vi.runAllTimersAsync();
  helpers.broken = undefined;
  helpers.started.length = 0;
  const next = lookUpName("wiki.example.test");
  expect(started()).toHaveLength(1);
  started()[0]!.emit("message", { host: "wiki.example.test", addresses: HOME });
  expect(await next).toEqual(HOME);
});

it("gets the system's own answers from a real helper", async () => {
  vi.useRealTimers();
  helpers.real = true;
  const addresses = await lookUpName("localhost");
  expect(addresses.map(({ address }) => address).some((address) => address === "127.0.0.1" || address === "::1")).toBe(true);
});
