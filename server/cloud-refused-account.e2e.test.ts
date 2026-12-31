// A real Cloud home (My Cloud) whose bots run on Devin and GitHub Copilot, both stand-ins: a refused account is called
// that, with a backup AI and without one, and an account that is not signed in there is still called that.
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cloudPairingSignature } from "./cloud-home.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = fileURLToPath(new URL("./", import.meta.url));
const HOST = "omb-t-7a6b5c4d3e2f.fly.dev";
const EDGE = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", origin: `https://${HOST}` };
const REFUSED = "Devin refused this request for the signed-in account. Check its Devin plan and credits, then try again.";
const SSO = "octocat must grant your token access to the acme-example organization.";
const secret = randomBytes(32).toString("base64url");
let home = "", base = "", log = "", token = "";
let child: ChildProcess | undefined;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
    ...EDGE, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers,
  } });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

/** What a new bot on `instanceId` shows after one message, besides its digest. */
async function rowsOf(instanceId: string, backup?: string) {
  const { instances } = (await api("GET", "/api/instances?fresh=1")).body;
  const on = (id: string) => ({ instanceId: id, model: instances.find((one: any) => one.instanceId === id).models.default });
  const { bot } = (await api("POST", "/api/bots", { name: `On ${instanceId}` })).body;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: on(instanceId), fallback: backup ? [on(backup)] : [] });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBeLessThan(300);
  const rows = async () => {
    const all = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
    return all.slice(all.findIndex((row) => row.role === "user") + 1).filter((row) => row.kind === "text" || row.kind === "activity");
  };
  await expect.poll(async () => (await rows()).some((row) => backup ? row.kind === "text" : row.tool), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((one: any) => one.id === bot.id)?.activity, { timeout: 15_000 }).not.toBe("working");
  return (await rows()).map((row) => row.tool ? { name: row.tool.name, code: row.tool.nameCode } : row.text);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omb-cloud-refused-"));
  const data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });
  const failure = (name: string, error: unknown) => {
    writeFileSync(join(home, name), JSON.stringify(error));
    return { FAKE_ACP_RPC_FAILURE_FILE: join(home, name) };
  };
  const devin = (displayName: string, environment: Record<string, string>) => ({ driver: "devinAgent", displayName, config: { cli: join(SERVER_DIR, "testing", "fake-acp-cli.ts") },
    environment: { FAKE_ACP_MODELS: "auto", FAKE_ACP_MODES: "accept-edits,smart,ask,plan,bypass", ...environment } });
  const copilotCli = join(home, "copilot.cjs");
  writeFileSync(copilotCli, '#!/usr/bin/env node\nconsole.log("GitHub Copilot CLI 1.0.129.");\n', { mode: 0o755 });
  const copilot = (fail: object) => ({ driver: "copilotAgent", displayName: "GitHub Copilot", config: { cli: copilotCli },
    environment: { FAKE_COPILOT: JSON.stringify({ account: { login: "octocat" }, turns: { hello: [{ fail }] } }) } });
  writeFileSync(join(data, "config.json"), JSON.stringify({ automaticRecovery: { enabled: false }, instances: {
    refused: devin("Devin", { WINDSURF_API_KEY: "engine-fixture-key", ...failure("refused.json", { code: -32603, message: "Internal error",
      data: { details: "API error (status 402 Payment Required): Your plan has no credits left. Ask an admin to add more.", service: "session", errorName: "APIError" } }) }),
    out: devin("Devin", failure("out.json", { code: -32000, message: "Please log in to use Devin. Use `/login` to authenticate again." })),
    spare: devin("Spare", { WINDSURF_API_KEY: "engine-fixture-key" }),
    copilotRefused: copilot({ errorType: "authorization", message: SSO, statusCode: 403 }),
    copilotExpired: copilot({ errorType: "authentication", message: "Your token has expired.", remediation: "sign_in", statusCode: 401 }),
  } }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const offline = `data:text/javascript,${encodeURIComponent('const real = globalThis.fetch; globalThis.fetch = async (url, init) => String(url).startsWith("http://127.0.0.1:") ? real(url, init) : new Response("offline fixture", { status: 503 });')}`;
  child = spawn(process.execPath, ["--import", offline, join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
    ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
    VITEST: "1", OMB_COPILOT_TEST_SDK: join(SERVER_DIR, "testing", "fake-copilot-sdk.ts"),
    OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "7d6c5b4a-3f2e-4d1c-8b0a-9f8e7d6c5b4a", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test",
    OMB_CLOUD_BOOTSTRAP_SECRET: secret, OMB_PUBLIC_URL: `https://${HOST}`,
  } });
  child.stdout?.on("data", (chunk) => { log += chunk; });
  child.stderr?.on("data", (chunk) => { log += chunk; });
  while (!await fetch(`${base}/api/health`).then((response) => response.ok, () => false)) {
    if (child.exitCode !== null) throw new Error(`the server exited:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const body = { label: "OpenMausBot app (Cloud)", ttlSeconds: 300 };
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const minted = await api("POST", "/api/cloud/pairing", body, { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
    "x-omb-cloud-signature": `v1=${cloudPairingSignature(secret, timestamp, nonce, JSON.stringify(body))}` });
  token = (await api("POST", "/api/auth/pair", { code: minted.body.code })).body.token;
}, 60_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("says why the account was refused, and nothing about signing in", async () => {
  expect(await rowsOf("refused")).toEqual([{ name: `error: ${REFUSED}`, code: "chat.notice.devinAccountRefused" }]);
}, 60_000);

it("carries a refused account's request on with the backup, for the same reason", async () => {
  expect((await rowsOf("refused", "spare")).slice(0, 2)).toEqual([
    { name: "recovery: Devin refused the signed-in account, so Spare took over.", code: "chat.notice.backupAccountRefused" },
    "hello from fake acp",
  ]);
}, 60_000);

it("still says an AI that is not signed in there is not", async () => {
  const rows = await rowsOf("out");
  expect(rows[0]).toMatchObject({ name: expect.stringMatching(/^error: Devin isn't signed in on My Cloud yet\./) });
  expect(rows[1]).toMatchObject({ name: expect.stringMatching(/^notice: Devin isn't signed in on My Cloud yet\. Sign in in Settings → AI to use it\./) });
}, 60_000);

it("names no account in GitHub's refusal, with a backup and without one", async () => {
  expect(await rowsOf("copilotRefused")).toEqual([{ name: expect.stringMatching(/^error: GitHub Copilot refused this request for the signed-in account\. Check its Copilot plan/), code: "chat.notice.copilotAccountRefused" }]);
  expect((await rowsOf("copilotRefused", "spare")).slice(0, 2)).toEqual([
    { name: "recovery: GitHub Copilot refused the signed-in account, so Spare took over.", code: "chat.notice.backupAccountRefused" },
    "hello from fake acp",
  ]);
}, 60_000);

it("asks for a new sign-in when GitHub no longer takes the one there", async () => {
  expect(await rowsOf("copilotExpired")).toMatchObject([
    { name: "error: GitHub Copilot isn't signed in on My Cloud yet." },
    { name: expect.stringMatching(/^notice: GitHub Copilot isn't signed in on My Cloud yet\. Sign in in Settings → AI to use it\./) },
  ]);
}, 60_000);
