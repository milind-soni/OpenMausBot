// A bot makes images and a clip with only keys connected and nothing chosen in Settings: the router picks each model from what
// the call asks for, and the cards name it. Providers are answered in the fixture (server/testing/fake-media-hooks.mjs): no key
// leaves it and nothing is paid for.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

const botSchema = z.object({ bot: z.object({ id: z.string(), activeTaskId: z.string() }) });
const messagesSchema = z.object({ messages: z.array(z.object({ media: z.object({ status: z.string(), tool: z.string(), model: z.string().optional(), reason: z.string().optional() }).optional() })) });
const sentSchema = z.object({ method: z.string(), host: z.string(), path: z.string(), body: z.record(z.string(), z.unknown()).optional() });

it("routes each image and clip to the model that suits it, from the keys connected", async () => {
  const session = await launchVerificationServer({ ...process.env, OMB_TEST_FAKE_MEDIA: "1", OMB_FAKE_IMAGE_API_URL: undefined }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = session.info;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, url);
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: url } });
  try {
    await api("/api/config", { imageGen: { geminiKey: "AIza-fixture-gemini-0000000000" }, openrouter: { key: "sk-or-v1-fixture-0000000000" } }, "PUT");
    const bot = botSchema.parse(await cli("new-bot", "--name", "Painter")).bot;
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: {
      steps: [
        { tool: "generate_image", arguments: { prompt: "a misty pine forest at dawn", aspect: "16:9" } },
        { tool: "generate_image", arguments: { prompt: 'a cafe poster that says "OPEN LATE"' } },
        { tool: "generate_video", arguments: { prompt: "waves rolling onto a beach" } },
      ],
      reply: "Here they are.",
    } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Make me a forest, a cafe poster and a beach clip.");
    expect(z.object({ status: z.string() }).parse(await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "60")).status).toBe("settled");

    const cards = messagesSchema.parse(await api(`/api/threads/${bot.activeTaskId}/messages`, undefined, "GET")).messages.flatMap((line) => line.media ? [line.media] : []);
    expect(cards).toEqual([
      { tool: "generate_image", status: "done", model: "gemini-3.1-flash-image" },
      { tool: "generate_image", status: "done", model: "openai/gpt-image-2" },
      { tool: "generate_video", status: "done", model: "google/veo-3.1-lite" },
    ].map((card) => expect.objectContaining(card)));
    const file = join(dataDir, "fake-media-requests.jsonl");
    const sent = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => sentSchema.parse(JSON.parse(line))) : [];
    expect(sent.filter((each) => each.method === "POST").map((each) => `${each.host}${each.path}${each.body?.model ? ` ${String(each.body.model)}` : ""}`)).toEqual([
      "generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent",
      "openrouter.ai/api/v1/images openai/gpt-image-2",
      "openrouter.ai/api/v1/videos google/veo-3.1-lite",
    ]);
  } finally {
    await session.close();
  }
}, 120_000);
