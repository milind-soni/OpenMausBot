import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";

let fixture: VerificationServer;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { origin: fixture.info.url, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  expect(response.ok, `${method} ${path}: ${text}`).toBe(true);
  return text ? JSON.parse(text) : null;
};
const dump = () => JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { argv: string[] };
const modelArg = () => { const { argv } = dump(); const at = argv.indexOf("--model"); return at >= 0 ? argv[at + 1] : undefined; };

let botId: string;
let pinned: string;
async function send(text: string) {
  const sent = await api("POST", `/api/bots/${botId}/messages`, { text });
  await expect.poll(async () => {
    const bot = (await api("GET", "/api/bots?messages=200")).bots.find((one: { id: string }) => one.id === botId);
    return !bot.busy && bot.messages.some((message: { role: string; kind: string; at: number }) => message.role === "bot" && message.kind === "text" && message.at >= sent.message.at);
  }, { timeout: 25_000, interval: 100 }).toBe(true);
}

beforeAll(async () => {
  fixture = await launchVerificationServer();
  const catalog = await runControlOmb(["models", "--url", fixture.info.url]) as { instances: Array<{ instanceId: string; models: { options: Array<{ id: string }> } }> };
  const options = catalog.instances.find((item) => item.instanceId === "claude")!.models.options;
  pinned = (options.find((item) => /sonnet/i.test(item.id)) ?? options[0]!).id;
  botId = (await api("POST", "/api/bots", { name: "Route fixture", modelSelection: { instanceId: "claude", model: pinned } })).bot.id;
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it("keeps the bot's model until Auto (task-routed) is switched on", async () => {
  await send("thanks!");
  expect(modelArg()).toBe(pinned);
}, 30_000);

it("uses the free tier for a short chat line and records why", async () => {
  await api("PATCH", `/api/bots/${botId}`, {
    taskRouting: true,
    taskRoutingTiers: {
      free: { instanceId: "claude", model: "claude-haiku-4-5" },
      daily: { instanceId: "claude", model: pinned },
      advanced: { instanceId: "claude", model: "claude-opus-5" },
    },
  });
  await send("thanks!");
  expect(modelArg()).toBe("claude-haiku-4-5");
  const bot = (await api("GET", "/api/bots?messages=20")).bots.find((one: { id: string }) => one.id === botId);
  const line = bot.messages.findLast((message: { role: string; kind: string; taskRoute?: { tier?: string; reason: string } }) => message.role === "user" && message.kind === "text");
  expect(line.taskRoute).toMatchObject({ tier: "free", reason: "free" });
  expect(bot.modelSelection.model).toBe(pinned);
}, 30_000);

it("lets a conversation's own model win", async () => {
  const listed = (await api("GET", "/api/bots?messages=0")).bots.find((one: { id: string }) => one.id === botId);
  await api("PATCH", `/api/bots/${botId}/tasks/${listed.threadId}`, { modelSelection: { instanceId: "claude", model: "claude-opus-5" } });
  await send("thanks again");
  expect(modelArg()).toBe("claude-opus-5");
}, 30_000);
