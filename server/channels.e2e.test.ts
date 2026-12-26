import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { verificationServerEnvironment } from "../scripts/control-omb.ts";
import { startFakeDiscord } from "./testing/fake-discord.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-claude-cli.ts");
const DISCORD_TOKEN = "discord-fixture-token";

const homes: string[] = [];
const children: ChildProcess[] = [];
const fakes: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const fake of fakes.splice(0)) await fake.close();
  for (const home of homes.splice(0)) await removeTempDir(home);
});

function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), "omb-channels-e2e-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLI } } },
  }));
  return home;
}

async function startServer(home: string, reply: string, env: Record<string, string>) {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT,
    env: { ...verificationServerEnvironment(process.env, home, port), FAKE_CLAUDE_REPLIES: JSON.stringify([reply]), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
    try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
  }, { timeout: 20_000, interval: 50 }).toBe(true);
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method, headers: { origin: base, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const bot = (await api("POST", "/api/bots", {
    name: "Channel bot", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
  })).body.bot as { id: string; threadId: string };
  return { api, bot };
}

const channel = (api: Awaited<ReturnType<typeof startServer>>["api"], botId: string, method: string, body?: unknown) =>
  api(method, `/api/bots/${botId}/channels/discord`, body);

describe("Discord channel", () => {
  it("receives a Gateway message and posts the bot reply to the channel", async () => {
    const fake = await startFakeDiscord({ [DISCORD_TOKEN]: { id: "900000000000000001", username: "ScoutBot" } });
    fakes.push(fake);
    const { api, bot } = await startServer(fixtureHome(), "Discord reply", { OMB_DISCORD_API_BASE: fake.restBase });

    expect(await channel(api, bot.id, "PATCH", { allowlist: { chats: ["chan-1"], guilds: ["guild-1"] }, requireMention: false }))
      .toMatchObject({ status: 200 });
    expect(await channel(api, bot.id, "PUT", { token: DISCORD_TOKEN }))
      .toMatchObject({ status: 200, body: { channel: { connected: true } } });
    await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}/channels`)).body.channels
      .find((one: { platform: string }) => one.platform === "discord")?.connection, { timeout: 15_000 }).toBe("connected");
    expect(fake.identifies).toHaveLength(1);

    fake.pushMessage(DISCORD_TOKEN, {
      channelId: "chan-1", guildId: "guild-1", author: { id: "user-1", username: "ada" }, content: "Hello from Discord",
    });
    await expect.poll(() => fake.sent.at(-1), { timeout: 20_000 }).toMatchObject({
      channelId: "chan-1", body: { content: "Discord reply" },
    });
    expect(await channel(api, bot.id, "DELETE")).toMatchObject({ status: 200, body: { channel: { connected: false } } });
  }, 60_000);
});
