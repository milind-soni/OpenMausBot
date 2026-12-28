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
const names = vi.hoisted(() => ({ lookUp: undefined as unknown as (host: string) => Promise<Array<{ address: string; family: number }>> }));
vi.mock("./name-lookup.ts", async (importOriginal) => ({ ...await importOriginal<typeof import("./name-lookup.ts")>(), lookUpName: (host: string) => names.lookUp(host) }));
const { NameLookupUnavailable } = await import("./name-lookup.ts");
const { connects, opens } = await import("./mcp-reach.ts");

const servers: Server[] = [];
afterEach(async () => {
  net.silent = net.tries = 0;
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

it("finds a server by its name, none where the name has no address or no answer, and can't tell without a lookup", async () => {
  const named = (await listen()).replace("127.0.0.1", "wiki.example.test");
  names.lookUp = async () => [{ address: "127.0.0.1", family: 4 }];
  expect(await opens(named, 10_000)).toBe(true);
  names.lookUp = async () => { throw new Error("No address for this name (ENOTFOUND)."); };
  expect(await opens(named, 10_000)).toBe(false);
  names.lookUp = () => new Promise(() => {});
  expect(await opens(named, 100)).toBe(false);
  names.lookUp = async () => { throw new NameLookupUnavailable(); };
  await expect(connects(named, true)).rejects.toThrow(NameLookupUnavailable);
});
