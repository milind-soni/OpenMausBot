import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearListenUrl, listenDiscoveryDir, listenUrlPath, publishListenUrl, readListenUrl, unpublishListenUrl, writeListenUrl } from "./listen-url.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-listen-url-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it("writes a user-only listen-url.json that round-trips while the pid is alive", () => {
  writeListenUrl("http://127.0.0.1:18799", dir, process.pid);
  expect(JSON.parse(readFileSync(listenUrlPath(dir), "utf8"))).toEqual({ url: "http://127.0.0.1:18799", pid: process.pid });
  expect(readListenUrl(dir)).toBe("http://127.0.0.1:18799");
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

it("publishListenUrl mirrors into the account data folder so MCP can find a named environment", () => {
  const discovery = listenDiscoveryDir();
  publishListenUrl("http://127.0.0.1:18799", dir, process.pid);
  expect(readListenUrl(dir)).toBe("http://127.0.0.1:18799");
  expect(readListenUrl(discovery)).toBe("http://127.0.0.1:18799");
  unpublishListenUrl(dir);
  expect(readListenUrl(dir)).toBeNull();
  expect(readListenUrl(discovery)).toBeNull();
});

it("does not clear a discovery record owned by another live pid", () => {
  const discovery = listenDiscoveryDir();
  const other = process.pid;
  publishListenUrl("http://127.0.0.1:11111", dir, other + 100_000);
  writeListenUrl("http://127.0.0.1:22222", discovery, other);
  unpublishListenUrl(dir, other + 100_000);
  expect(readListenUrl(dir)).toBeNull();
  expect(readListenUrl(discovery)).toBe("http://127.0.0.1:22222");
  clearListenUrl(discovery);
});

it("does not replace a live foreign discovery record on publish", () => {
  const discovery = listenDiscoveryDir();
  writeListenUrl("http://127.0.0.1:33333", discovery, process.pid);
  publishListenUrl("http://127.0.0.1:44444", dir, process.pid + 100_000);
  expect(JSON.parse(readFileSync(listenUrlPath(dir), "utf8"))).toEqual({ url: "http://127.0.0.1:44444", pid: process.pid + 100_000 });
  expect(readListenUrl(discovery)).toBe("http://127.0.0.1:33333");
  clearListenUrl(dir);
  clearListenUrl(discovery);
});

