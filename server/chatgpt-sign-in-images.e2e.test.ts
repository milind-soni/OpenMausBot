import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

const botSchema = z.object({ bot: z.object({ id: z.string(), activeTaskId: z.string() }) });
const waitSchema = z.object({ status: z.string() });
const messagesSchema = z.object({ messages: z.array(z.object({ attachments: z.array(z.object({ kind: z.string() })).optional(), media: z.object({ status: z.string(), model: z.string().optional() }).optional() })) });
const evidenceSchema = z.object({ botId: z.string(), evidence: z.array(z.object({ step: z.unknown().optional(), response: z.object({ result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }) }).optional() })) });

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: object) => `${b64({ alg: "none" })}.${b64(claims)}.fixture`;

/** A made-up Codex ChatGPT login for the account the fake Codex reports; never a real one. */
function codexLogin(home: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {
    access_token: jwt({ exp, "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture" } }), refresh_token: "refresh-fixture",
    account_id: "acct-fixture", id_token: jwt({ sub: "user-fixture", email: "ada@example.test" }),
  } }), { mode: 0o600 });
}

async function claudeBotAsksForAPicture(switchedOn: boolean) {
  const session = await launchVerificationServer({ ...process.env, OMB_FAKE_IMAGE_API_URL: undefined, OMB_TEST_FAKE_MEDIA: "1" }, undefined, undefined, undefined, undefined, { scripted: true }, ["codex"]);
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } });
  const dataDir = session.info.dataDir, planPath = join(dataDir, "room-plan.json");
  try {
    codexLogin(dataDir);
    await request("/api/config", { method: "PUT", body: JSON.stringify({ features: { chatgptSignIn: switchedOn } }) }, session.info.url);
    const bot = botSchema.parse(await cli("new-bot", "--name", "Claude artist")).bot;
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [{ tool: "generate_image", arguments: { prompt: "a red fox in the snow" } }], reply: "" } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Make a picture of a red fox in the snow.");
    const status = waitSchema.parse(await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status;
    const evidence = readFileSync(planPath + ".evidence.jsonl", "utf8").trim().split("\n").map((line) => evidenceSchema.parse(JSON.parse(line))).find((entry) => entry.botId === bot.id)!;
    const step = evidence.evidence.find((entry) => entry.step)?.response?.result;
    const messages = messagesSchema.parse(await request(`/api/threads/${bot.activeTaskId}/messages`, {}, session.info.url)).messages;
    const log = join(dataDir, "fake-media-requests.jsonl");
    const requests = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { host: string; path: string; body?: { model?: string; quality?: string } }) : [];
    return { status, step, messages, requests };
  } finally {
    await session.close();
  }
}

it("makes a Claude bot's picture on the ChatGPT sign-in with no image key, while ChatGPT sign-in is on", async () => {
  const { status, step, messages, requests } = await claudeBotAsksForAPicture(true);
  expect(status).toBe("settled");
  expect(step?.isError).toBeFalsy();
  expect(requests.filter((entry) => entry.path.includes("/images/"))).toEqual([expect.objectContaining({ host: "chatgpt.com", path: "/backend-api/codex/images/generations", body: expect.objectContaining({ model: "gpt-image-2", quality: "medium" }) })]);
  const shown = messages.filter((message) => (message.attachments ?? []).some((attachment) => attachment.kind === "image"));
  expect(shown).toHaveLength(1);
  expect(shown[0]!.media).toMatchObject({ status: "done", model: "gpt-image-2" });
}, 90_000);

it("makes no picture there and sends nothing to ChatGPT while it is off", async () => {
  const { step, requests } = await claudeBotAsksForAPicture(false);
  expect(step?.content[0]?.text).toContain("No image key is connected");
  expect(requests.filter((entry) => entry.path.includes("/images/"))).toEqual([]);
}, 90_000);
