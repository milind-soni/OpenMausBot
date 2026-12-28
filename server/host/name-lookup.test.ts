import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

class Helper extends EventEmitter {
  asked: Array<{ id: number; host: string }> = [];
  killed = false;
  unref = () => {};
  send = (question: { id: number; host: string }) => { this.asked.push(question); };
  /** Answers the latest question about `host`, or `question`. */
  reply(host: string, answer: object, question = this.asked.findLast((each) => each.host === host)!) { this.emit("message", { ...question, ...answer }); }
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
  expect(helper!.asked.map(({ host }) => host)).toEqual(["wiki.example.test", "notes.example.test"]);
  helper!.reply("notes.example.test", { addresses: HOME });
  expect(await notes, "not held up by the name before it").toEqual(HOME);
  helper!.reply("wiki.example.test", { code: "ENOTFOUND" });
  for (const each of await Promise.allSettled(wiki)) expect(each).toMatchObject({ status: "rejected" });
  await vi.advanceTimersByTimeAsync(1_000);
  void lookUpName("wiki.example.test").catch(() => {});
  expect(started(), "still there for the next try").toHaveLength(1);
  helper!.reply("wiki.example.test", { addresses: HOME });
  await vi.runAllTimersAsync();
  expect(helper!.killed).toBe(true);
});

it("gives up on a name nobody answers, and stops the helper that still waits for it", async () => {
  const gone = expect(lookUpName("gone.example.test")).rejects.not.toBeInstanceOf(NameLookupUnavailable);
  await vi.runAllTimersAsync();
  await gone;
  expect(started()[0]!.killed).toBe(true);
});

it("takes no late answer to a question it gave up on for the answer to a new one about the same name", async () => {
  const first = expect(lookUpName("notes.example.test")).rejects.toThrow("No answer");
  const [helper] = started(), late = helper!.asked[0]!;
  await vi.advanceTimersByTimeAsync(4_000);
  await first;
  const again = lookUpName("notes.example.test");
  helper!.reply("notes.example.test", { code: "EAI_AGAIN" }, late);
  helper!.reply("notes.example.test", { addresses: HOME });
  expect(await again).toEqual(HOME);
  expect(started()).toHaveLength(1);
});

it("says so when the helper can't run, and starts another for the next name", async () => {
  const lost = expect(lookUpName("wiki.example.test")).rejects.toBeInstanceOf(NameLookupUnavailable);
  started()[0]!.emit("error", new Error("spawn EAGAIN"));
  await lost;
  const next = lookUpName("wiki.example.test");
  expect(started()).toHaveLength(2);
  started()[1]!.reply("wiki.example.test", { addresses: HOME });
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
  started()[0]!.reply("wiki.example.test", { addresses: HOME });
  expect(await next).toEqual(HOME);
});

it("gets the system's own answers from a real helper", async () => {
  vi.useRealTimers();
  helpers.real = true;
  const addresses = await lookUpName("localhost");
  expect(addresses.map(({ address }) => address).some((address) => address === "127.0.0.1" || address === "::1")).toBe(true);
});
