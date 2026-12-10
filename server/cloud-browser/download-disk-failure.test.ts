import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { createCloudBrowser } from "./index.ts";
import { createCloudBrowserRails } from "./rails.ts";
import { profileKey, providerOps } from "./remote.ts";
import { RELAY_KEY, startFakeComputer, type FakeComputer } from "./testing/fake-computer.ts";

let fake: FakeComputer;
let dir: string;
let cloud: ReturnType<typeof createCloudBrowser> | undefined;

beforeEach(async () => {
  fake = await startFakeComputer();
  vi.stubEnv("OMB_CLOUD_BOAT_URL", `${fake.base}/api/v1`);
  vi.stubEnv("OMB_CLOUD_BOAT_TOKEN", RELAY_KEY);
  vi.stubEnv("OMB_CLOUD_BROWSER", undefined);
  dir = mkdtempSync(join(tmpdir(), "omb-browser-disk-"));
});
afterEach(async () => {
  cloud?.closeAll();
  vi.unstubAllEnvs();
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps a download after a real disk-stat failure, delivers later files and retries the first at close", async () => {
  const folder = join(dir, "working");
  mkdirSync(folder);
  const key = profileKey("scout");
  const downloadPath = (guid: string) => `/home/user/.omb-browser/.downloads/${key}/${guid}`;
  const checked: string[] = [];
  cloud = createCloudBrowser({
    dataDir: dir,
    ops: () => providerOps(() => ({}) as AppConfig),
    used: () => {}, closeEngine: async () => {}, held: () => false, log: () => {}, pollMs: 5,
    rails: createCloudBrowserRails({ dataDir: dir }),
    folder: () => folder,
    disk: (path) => {
      checked.push(path);
      statfsSync(path);
      // Disk existence is real; the allowance does not depend on this test machine's available space.
      return { free: 100 * 1024 ** 3, total: 200 * 1024 ** 3 };
    },
  });
  expect(await cloud.open({ session: "bot-scout", botId: "scout", refusal: null })).toHaveProperty("cdpUrl");
  const finish = (guid: string, name: string, bytes: string) => {
    fake.files.set(downloadPath(guid), Buffer.from(bytes));
    fake.emit(key, "Browser.downloadWillBegin", { guid, suggestedFilename: name, url: "https://files.example/download" });
    fake.emit(key, "Browser.downloadProgress", { guid, state: "completed", totalBytes: Buffer.byteLength(bytes), receivedBytes: Buffer.byteLength(bytes) });
  };

  // A bot's saved cwd can disappear after its browser opened; the real statfs then raises ENOENT.
  rmSync(folder, { recursive: true });
  finish("first-guid", "first.txt", "first download");
  await vi.waitFor(() => expect(cloud!.takeNotes("bot-scout")).toEqual([
    expect.stringContaining('"first.txt" was downloaded in the browser but could not be brought to your working folder'),
  ]));
  expect(checked).toEqual([folder]);
  expect(fake.files.has(downloadPath("first-guid"))).toBe(true);

  mkdirSync(folder);
  finish("second-guid", "second.txt", "second download");
  await vi.waitFor(() => expect(existsSync(join(folder, "downloads", "second.txt"))).toBe(true));
  expect(readFileSync(join(folder, "downloads", "second.txt"), "utf8")).toBe("second download");
  await vi.waitFor(() => expect(fake.files.has(downloadPath("second-guid"))).toBe(false));
  expect(fake.files.has(downloadPath("first-guid"))).toBe(true);

  await cloud.close("bot-scout");
  expect(readFileSync(join(folder, "downloads", "first.txt"), "utf8")).toBe("first download");
  expect(fake.files.has(downloadPath("first-guid"))).toBe(false);
  expect(cloud.active("bot-scout")).toBeNull();
  expect(checked).toEqual([folder, folder, folder]);
});
