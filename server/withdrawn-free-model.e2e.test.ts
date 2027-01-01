import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

const GONE = { instanceId: "opencodeGo", model: "opencode/gone-free" };

/** A server whose saved default is a free OpenCode model that OpenCode, listing `offered`, no longer has. */
async function withdrawn(offered: string) {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "happy" }, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, (config, dataDir) => {
    const models = join(dataDir, "opencode-models");
    writeFileSync(models, offered);
    config.defaultModelSelection = GONE;
    config.instances.opencodeGo = {
      driver: "opencodeGo", displayName: "OpenCode",
      config: { cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)) },
      environment: { FAKE_ACP_VERSION: "1.18.27", FAKE_ACP_MODELS_FILE: models, FAKE_ACP_TEXT_REPLY: "Answered.",
        FAKE_ACP_MODEL_COSTS: JSON.stringify({ "opencode/paid": { input: 1, output: 1 } }) },
    };
  });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  /** New bot as the app makes it: on the default the server offers, sent back to be checked. */
  const newBot = async (name: string) => {
    const { modelSelection } = (await api("GET", "/api/bot-defaults")).body;
    const made = await api("POST", "/api/bots", { name, useDefaults: false, ...(modelSelection.model ? { modelSelection, requireAvailableModel: true } : {}) });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.bot;
  };
  const said = async (id: string): Promise<string[]> => (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === id)
    .messages.map((message: any) => message.text ?? message.tool?.name ?? "");
  return { api, newBot, said, close: () => fixture.close() };
}

it("a new bot runs another free model, and says so once, when OpenCode withdrew the saved one", async () => {
  const server = await withdrawn("opencode/paid,opencode/still-free");
  try {
    const plain = (await server.api("POST", "/api/bots", { name: "Plain" })).body.bot;
    for (const bot of [await server.newBot("From the app"), plain]) {
      for (const turn of [1, 2]) {
        expect((await server.api("POST", `/api/bots/${bot.id}/messages`, { text: "hi" })).status).toBe(202);
        await expect.poll(async () => (await server.said(bot.id)).filter((line) => line === "Answered.").length, { timeout: 20_000 }).toBe(turn);
        await expect.poll(async () => (await server.api("GET", "/api/bots")).body.bots.some((each: any) => each.busy), { timeout: 20_000 }).toBe(false);
      }
      expect((await server.said(bot.id)).filter((line) => line.includes("no longer offers"))).toEqual([
        expect.stringContaining("OpenCode no longer offers opencode/gone-free, so this conversation uses opencode/still-free."),
      ]);
    }
    // Only the saved default passes: a missing model named outright is still refused.
    expect((await server.api("POST", "/api/bots", { name: "Typo", modelSelection: { ...GONE, model: "opencode/typo-free" }, requireAvailableModel: true })).status).toBe(400);
  } finally {
    await server.close();
  }
}, 90_000);

it("a new bot asks for an AI, and takes no paid model, when OpenCode offers no other free one", async () => {
  const server = await withdrawn("opencode/paid");
  try {
    const bot = await server.newBot("From the app");
    expect(bot.modelSelection).toEqual({ instanceId: "", model: "" });
    expect(await server.api("POST", `/api/bots/${bot.id}/messages`, { text: "hi" }))
      .toEqual({ status: 409, body: { error: "Connect an AI first, so bots can answer.", code: "no_ai" } });
  } finally {
    await server.close();
  }
}, 60_000);
