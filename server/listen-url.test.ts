import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  clearListenUrl,
  listenChallengeDigest,
  listenChallengeResponse,
  listenDiscoveryDir,
  listenUrlPath,
  publishListenUrl,
  readListenUrl,
  readListenUrlRecord,
  unpublishListenUrl,
  writeListenUrl,
} from "./listen-url.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-listen-url-")); });
afterEach(async () => {
  await unpublishListenUrl(dir).catch(() => undefined);
  clearListenUrl(listenDiscoveryDir());
  rmSync(dir, { recursive: true, force: true });
});

async function openMausBotStub(proof?: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const nonce = req.headers["x-omb-listen-nonce"];
    if (typeof nonce === "string" && proof) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(listenChallengeDigest(proof, nonce));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ app: "openmausbot" }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

it("writes a user-only listen-url.json that round-trips while the pid is alive", () => {
  const proof = writeListenUrl("http://127.0.0.1:18799", dir, process.pid);
  expect(JSON.parse(readFileSync(listenUrlPath(dir), "utf8"))).toEqual({ url: "http://127.0.0.1:18799", pid: process.pid, proof });
  expect(readListenUrl(dir)).toBe("http://127.0.0.1:18799");
  expect(readListenUrlRecord(dir)?.proof).toBe(proof);
});

it("ignores a stale file whose pid is gone, and clearListenUrl removes it", () => {
  writeListenUrl("http://127.0.0.1:28799", dir, 999_999_999);
  expect(readListenUrl(dir, () => false)).toBeNull();
  writeFileSync(listenUrlPath(dir), "{not json");
  expect(readListenUrl(dir)).toBeNull();
  writeListenUrl("http://127.0.0.1:8799", dir, process.pid);
  clearListenUrl(dir);
  expect(readListenUrl(dir)).toBeNull();
});

it("publishListenUrl mirrors into the account data folder so MCP can find a named environment", async () => {
  const discovery = listenDiscoveryDir();
  await publishListenUrl("http://127.0.0.1:18799", dir, process.pid);
  expect(readListenUrl(dir)).toBe("http://127.0.0.1:18799");
  expect(readListenUrl(discovery)).toBe("http://127.0.0.1:18799");
  const proof = readListenUrlRecord(discovery)!.proof;
  expect(listenChallengeResponse("abcd1234")).toBe(listenChallengeDigest(proof, "abcd1234"));
  await unpublishListenUrl(dir);
  expect(readListenUrl(dir)).toBeNull();
  expect(readListenUrl(discovery)).toBeNull();
  expect(listenChallengeResponse("abcd1234")).toMatch(/^[0-9a-f]{64}$/);
  expect(listenChallengeResponse("abcd1234")).not.toBe(listenChallengeDigest(proof, "abcd1234"));
});

it("does not clear a discovery record owned by another live pid", async () => {
  const discovery = listenDiscoveryDir();
  const other = process.pid;
  await publishListenUrl("http://127.0.0.1:11111", dir, other + 100_000);
  writeListenUrl("http://127.0.0.1:22222", discovery, other);
  await unpublishListenUrl(dir, other + 100_000);
  expect(readListenUrl(dir)).toBeNull();
  expect(readListenUrl(discovery)).toBe("http://127.0.0.1:22222");
  clearListenUrl(discovery);
});

it("does not replace a discovery record still answered by another OpenMausBot", async () => {
  const discovery = listenDiscoveryDir();
  const heldProof = "a".repeat(64);
  const held = await openMausBotStub(heldProof);
  try {
    writeListenUrl(held.url, discovery, process.pid, heldProof);
    await publishListenUrl("http://127.0.0.1:44444", dir, process.pid + 100_000);
    expect(JSON.parse(readFileSync(listenUrlPath(dir), "utf8"))).toMatchObject({ url: "http://127.0.0.1:44444", pid: process.pid + 100_000 });
    expect(readListenUrl(discovery)).toBe(held.url);
  } finally {
    clearListenUrl(dir);
    clearListenUrl(discovery);
    await held.close();
  }
});

it("replaces a discovery record whose pid is alive but no longer OpenMausBot", async () => {
  const discovery = listenDiscoveryDir();
  writeListenUrl("http://127.0.0.1:1", discovery, process.pid);
  await publishListenUrl("http://127.0.0.1:55555", dir, process.pid + 100_000);
  expect(readListenUrl(discovery, () => true)).toBe("http://127.0.0.1:55555");
  clearListenUrl(dir);
  clearListenUrl(discovery);
});

it("claims through ownership when the data dir is the discovery folder", async () => {
  const discovery = listenDiscoveryDir();
  const heldProof = "b".repeat(64);
  const held = await openMausBotStub(heldProof);
  try {
    writeListenUrl(held.url, discovery, process.pid, heldProof);
    await publishListenUrl("http://127.0.0.1:66666", discovery, process.pid + 100_000);
    expect(readListenUrl(discovery)).toBe(held.url);
  } finally {
    clearListenUrl(discovery);
    await held.close();
  }
});

it("settles a pending publish before unpublish clears the discovery record", async () => {
  const discovery = listenDiscoveryDir();
  const heldProof = "c".repeat(64);
  const held = await openMausBotStub(heldProof);
  try {
    writeListenUrl(held.url, discovery, process.pid, heldProof);
    const publishing = publishListenUrl("http://127.0.0.1:77777", dir, process.pid + 100_000);
    await unpublishListenUrl(dir, process.pid + 100_000);
    await publishing;
    expect(readListenUrl(discovery)).toBe(held.url);
    expect(readListenUrl(dir)).toBeNull();
  } finally {
    clearListenUrl(dir);
    clearListenUrl(discovery);
    await held.close();
  }
});
