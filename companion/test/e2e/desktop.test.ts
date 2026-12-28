import { expect, it, vi } from "vitest";
import { desktopSession } from "../../src/e2e/desktop.ts";
import { descriptorFor } from "../../src/e2e/descriptor.ts";
import { generateKeyPair } from "../../src/e2e/noise.ts";

const address = "http://host.example.ts.net:8810";
const descriptor = descriptorFor(generateKeyPair().publicKey);
const access = { endpoint: address, token: "fixture", e2e: descriptor };

it("refuses hosted endpoints and invalid descriptors before dialing", () => {
  const connect = vi.fn();
  expect(() => desktopSession({ ...access, endpoint: "https://example.com" }, connect)).toThrow();
  expect(() => desktopSession({ ...access, e2e: { v: 2 } }, connect)).toThrow();
  expect(connect).not.toHaveBeenCalled();
});

it("shares one dial and opens a fresh stream per request, including after disconnection", async () => {
  let disconnect!: (code: number) => void;
  const closed = new Promise<number>(resolve => { disconnect = resolve; });
  const openStream = vi.fn();
  const shutdown = vi.fn();
  const connect = vi.fn(async () => ({ closed, openStream, shutdown }));
  const restored = vi.fn();
  const session = desktopSession(access, connect, restored);
  await Promise.all([session.openStream(), session.openStream()]);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ url: "ws://host.example.ts.net:8810/v1/e2e" }));
  expect(openStream).toHaveBeenCalledTimes(2);
  expect(restored).not.toHaveBeenCalled();
  const original = session.signal;
  disconnect(1000);
  await closed;
  expect(original.aborted).toBe(true);
  expect(session.signal.aborted).toBe(false);
  await session.openStream();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(restored).toHaveBeenCalledTimes(1);
  session.shutdown();
  await expect(session.openStream()).rejects.toThrow();
});

it("closes a pending dial on shutdown without sending a request", async () => {
  const openStream = vi.fn(), shutdown = vi.fn();
  const session = desktopSession(access, async () => ({ closed: new Promise<number>(() => {}), openStream, shutdown }));
  const pending = session.openStream();
  session.shutdown();
  await expect(pending).rejects.toThrow();
  expect(shutdown).toHaveBeenCalledOnce();
  expect(openStream).not.toHaveBeenCalled();
});

it("identifies the pinned desktop key independently of its address", () => {
  const identity = desktopSession(access).speechHost;
  expect(identity).toMatch(/^desktop:[a-f0-9]{32}$/);
  expect(desktopSession({ ...access, endpoint: "http://alias.ts.net" }).speechHost).toBe(identity);
  expect(desktopSession({ ...access, e2e: descriptorFor(generateKeyPair().publicKey) }).speechHost).not.toBe(identity);
});
