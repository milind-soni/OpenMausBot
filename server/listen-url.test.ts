import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { listenUrlPath, publishListenUrl, readListenUrl, unpublishListenUrl } from "./listen-url.ts";

let dir: string;
let exitListeners: unknown[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-listen-url-"));
  exitListeners = process.listeners("exit");
});
afterEach(() => {
  for (const listener of process.listeners("exit")) if (!exitListeners.includes(listener)) process.removeListener("exit", listener as () => void);
  rmSync(dir, { recursive: true, force: true });
});

const bound = (port: number) => ({ address: () => ({ address: "127.0.0.1", family: "IPv4", port }) });
const record = (value: unknown) => writeFileSync(listenUrlPath(dir), JSON.stringify(value));

it("records the port the server bound, readable only by the person, while its pid lives", () => {
  publishListenUrl(bound(18799), dir);
  expect(JSON.parse(readFileSync(listenUrlPath(dir), "utf8"))).toEqual({ url: "http://127.0.0.1:18799", pid: process.pid });
  if (process.platform !== "win32") expect(statSync(listenUrlPath(dir)).mode & 0o777).toBe(0o600);
  expect(readListenUrl(dir)).toBe("http://127.0.0.1:18799");
  expect(readListenUrl(dir, () => false)).toBeNull();
});

it("writes nothing for a server that is not listening", () => {
  publishListenUrl({ address: () => null }, dir);
  expect(existsSync(listenUrlPath(dir))).toBe(false);
});

it("removes its own record when the process exits, and leaves a newer server's", () => {
  const before = process.listeners("exit").length;
  publishListenUrl(bound(8799), dir);
  const onExit = process.listeners("exit").slice(before);
  expect(onExit).toHaveLength(1);
  record({ url: "http://127.0.0.1:8800", pid: process.pid + 1 });
  (onExit[0] as () => void)();
  expect(existsSync(listenUrlPath(dir))).toBe(true);
  record({ url: "http://127.0.0.1:8799", pid: process.pid });
  unpublishListenUrl(dir);
  expect(existsSync(listenUrlPath(dir))).toBe(false);
});

it("reads only a plain loopback origin with a pid, so the file cannot send the token elsewhere", () => {
  const alive = () => true;
  for (const url of ["http://evil.example:8799", "https://127.0.0.1:8799", "http://127.0.0.1:8799/path", "http://127.0.0.1:99999", "http://localhost:8799", "http://127.0.0.1"]) {
    record({ url, pid: process.pid });
    expect(readListenUrl(dir, alive), url).toBeNull();
  }
  record({ url: "http://127.0.0.1:8799" });
  expect(readListenUrl(dir, alive)).toBeNull();
  writeFileSync(listenUrlPath(dir), "{not json");
  expect(readListenUrl(dir, alive)).toBeNull();
  rmSync(listenUrlPath(dir));
  expect(readListenUrl(dir, alive)).toBeNull();
});
