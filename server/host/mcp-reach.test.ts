import { EventEmitter } from "node:events";
import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ silent: 0, tries: 0 }));
vi.mock("node:net", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:net")>();
  return { ...real, connect: (...args: Parameters<typeof real.connect>) => {
    net.tries += 1;
    if (net.silent <= 0) return real.connect(...args);
    net.silent -= 1;
    return Object.assign(new EventEmitter(), { destroy: () => {} });
  } };
});
const names = vi.hoisted(() => ({ asked: [] as string[], answer: new Map<string, () => void>() }));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:dns/promises")>(),
  lookup: (host: string) => {
    names.asked.push(host);
    return new Promise((resolve) => { names.answer.set(host, () => resolve([{ address: "127.0.0.1", family: 4 }])); });
  },
}));
const { connects, opens } = await import("./mcp-reach.ts");

const servers: Server[] = [];
afterEach(async () => {
  net.silent = net.tries = 0;
  names.asked.length = 0;
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function listen(port = 0, received: Buffer[] = []): Promise<string> {
  const server = createServer((socket) => { socket.on("data", (chunk: Buffer) => received.push(chunk)); socket.on("error", () => {}); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}
async function closedPort(): Promise<string> {
  const url = await listen();
  await new Promise((resolve) => servers.pop()!.close(resolve));
  return url;
}

it("opens a connection to a server that takes one, sending nothing over it, and none to a port nobody listens on", async () => {
  const received: Buffer[] = [];
  const url = await listen(0, received);
  expect(await opens(url, 10_000)).toBe(true);
  await vi.waitFor(async () => expect(await new Promise((resolve) => servers[0]!.getConnections((_error, count) => resolve(count)))).toBe(0));
  expect(received).toEqual([]);
  expect(await opens(await closedPort(), 10_000)).toBe(false);
});

it("gives up on an address that never answers", async () => {
  net.silent = 1;
  expect(await opens("http://203.0.113.1/mcp", 100)).toBe(false);
});

it("sees a connection that opened while this process was too busy to look, however long past the limit", async () => {
  const url = await listen();
  const answer = opens(url, 50);
  await new Promise((resolve) => setImmediate(resolve));
  const until = performance.now() + 400;
  while (performance.now() < until);
  expect(await answer).toBe(true);
});

it("tries patiently twice, so one lost try or a server that starts meanwhile is not taken for a dead one", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  net.silent = 1;
  const lost = connects(await listen(), true);
  const url = await closedPort();
  const starting = connects(url, true);
  await vi.waitFor(() => expect(net.tries).toBe(2));
  await listen(Number(new URL(url).port));
  vi.advanceTimersByTime(1_500);
  expect(await starting).toBe(true);
  expect(await lost).toBe(true);
  expect(net.tries).toBe(4);
});

it("tries briefly once", async () => {
  expect(await connects(await closedPort(), false)).toBe(false);
  expect(net.tries).toBe(1);
});

it("looks up one name at a time however many hang, and once for all tries of it; the others get their turn and their full time", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "setImmediate"] });
  const port = new URL(await listen()).port, url = (host: string) => `http://${host}.example.test:${port}/mcp`;
  const [gone, slow, fine] = ["gone", "slow", "fine"].map(url) as [string, string, string];
  const verdicts: Record<string, boolean> = {};
  const patient = [gone, slow, fine].map((each) => connects(each, true).then((open) => { verdicts[each] = open; }));
  const brief = Promise.all([connects(gone, false), connects(fine, false)]);
  await vi.advanceTimersByTimeAsync(400);
  expect(await brief).toEqual([false, false]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(names.asked).toEqual(["gone.example.test"]);
  expect(verdicts, "a name still waiting is not judged").toEqual({ [gone]: false });
  names.answer.get("gone.example.test")!();
  await vi.waitFor(() => expect(names.asked).toEqual(["gone.example.test", "slow.example.test"]));
  names.answer.get("slow.example.test")!();
  await vi.waitFor(() => expect(names.asked).toHaveLength(3));
  names.answer.get("fine.example.test")!();
  await vi.waitFor(() => expect(verdicts).toEqual({ [gone]: false, [slow]: true, [fine]: true }));
  vi.useRealTimers();
  await Promise.all(patient);
});
