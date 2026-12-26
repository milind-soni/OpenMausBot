// A server that a test starts is no install: it must not check in as one, nor register with the connected-apps service.
// Both ask whether they run from the sources, so CI's shards, whose servers are bundled (server-bundle.ts), test the answer.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { DAILY_CHECKIN_FILE } from "../daily-checkin.ts";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { freePortBlock } from "./ports.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The public files the sources ask for too: the model list, and the newest Codex version where this machine has Codex.
const MODEL_LIST = "raw.githubusercontent.com";
const CODEX_RELEASE = "registry.npmjs.org";
const SERVERS: Array<[string, Record<string, string>]> = [
  ["a self-hosted server", {}],
  ["a personal Cloud", {
    OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "5c9e3d2f-0b8a-4f7e-9d6c-2b3c4d5e6f70", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test",
    OMB_CLOUD_BOOTSTRAP_SECRET: "x".repeat(43), OMB_PUBLIC_URL: "https://omb-u-0a1b2c3d4e5f.homes.example",
  }],
];

let child: ChildProcess | undefined;
let home = "";
afterEach(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
});

it.each(SERVERS)("%s asks for public files and nothing else", async (_name, env) => {
  home = mkdtempSync(join(tmpdir(), "omb-test-server-contacts-"));
  const asked = join(home, "asked.txt");
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  // Refuses every request that would leave this machine, and writes down its address.
  const offline = `data:text/javascript,${encodeURIComponent(`import { appendFileSync } from "node:fs";
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input?.url ?? input);
      if (url.startsWith("http://127.0.0.1:")) return real(input, init);
      appendFileSync(${JSON.stringify(asked)}, url + "\\n");
      return new Response("offline fixture", { status: 503 });
    };`)}`;
  child = spawn(process.execPath, ["--import", offline, join(ROOT, "server", "index.ts")], {
    cwd: ROOT, stdio: "ignore",
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMB_DATA_DIR: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), ...env },
  });
  await expect.poll(async () => (await fetch(`${url}/api/health`).catch(() => null))?.ok, { timeout: 30_000 }).toBe(true);
  await fetch(`${url}/api/config`);
  const hosts = () => [...new Set(existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").map((line) => new URL(line).host) : [])];
  await expect.poll(hosts, { timeout: 10_000 }).toContain(MODEL_LIST);
  expect(hosts().filter((host) => host !== MODEL_LIST && host !== CODEX_RELEASE)).toEqual([]);
  expect(existsSync(join(home, DAILY_CHECKIN_FILE))).toBe(false);
}, 60_000);
