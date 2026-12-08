import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { startFakeImageApi, type FakeImageApi } from "./testing/fake-image-api.ts";

const botSchema = z.object({ bot: z.object({ id: z.string(), activeTaskId: z.string() }) });
const waitSchema = z.object({ status: z.string() });
const evidenceSchema = z.object({
  botId: z.string(),
  evidence: z.array(z.object({
    step: z.unknown().optional(),
    result: z.object({ tools: z.array(z.object({ name: z.string() })).optional() }).optional(),
    response: z.object({ result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }) }).optional(),
  })),
});
const messagesSchema = z.object({
  messages: z.array(z.object({
    role: z.string(),
    text: z.string().optional(),
    attachments: z.array(z.object({ kind: z.string(), path: z.string(), mime: z.string() })).optional(),
    media: z.object({ status: z.string(), tool: z.string(), model: z.string().optional() }).optional(),
  })),
});

interface ImageFixture {
  images: FakeImageApi;
  configure: (patch: unknown) => Promise<void>;
  newBot: (name: string) => Promise<z.infer<typeof botSchema>["bot"]>;
  ask: (bot: { id: string; activeTaskId: string }, text: string) => Promise<string>;
  savePlan: (plan: Record<string, unknown>) => void;
  turnOf: (botId: string) => z.infer<typeof evidenceSchema>;
  messages: (threadId: string) => Promise<z.infer<typeof messagesSchema>["messages"]>;
  savedImages: () => string[];
  stageAttachment: (name: string, content: string) => string;
  api: (path: string, body?: unknown, method?: string) => Promise<unknown>;
  /** As the app in a browser sends it: a person's own line, not a local program's. */
  typed: (path: string, body: unknown) => Promise<unknown>;
  /** Stores a picture as the composer does and returns its path. */
  upload: (bytes: Buffer) => Promise<string>;
}

async function withImageFixture(test: (f: ImageFixture) => Promise<void>) {
  // A fake image URL exported in the shell would configure Custom in every fixture.
  const session = await launchVerificationServer({ ...process.env, OMB_FAKE_IMAGE_API_URL: undefined }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } });
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url);
  let images: FakeImageApi | undefined;
  const dataDir = session.info.dataDir;
  const planPath = join(dataDir, "room-plan.json");
  try {
    images = await startFakeImageApi();
    await test({
      images,
      api,
      typed: (path, body) => request(path, { method: "POST", body: JSON.stringify(body), headers: { origin: new URL(session.info.url).origin } }, session.info.url),
      upload: async (bytes) => z.object({ path: z.string() }).parse(await request("/api/attachments", {
        method: "POST", body: new Uint8Array(bytes), headers: { "content-type": "image/png", origin: new URL(session.info.url).origin },
      }, session.info.url)).path,
      configure: async (patch) => { await api("/api/config", patch, "PUT"); },
      newBot: async (name) => botSchema.parse(await cli("new-bot", "--name", name)).bot,
      ask: async (bot, text) => {
        await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text);
        return waitSchema.parse(await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status;
      },
      savePlan: (plan) => writeFileSync(planPath, JSON.stringify(plan)),
      turnOf: (botId) => {
        const lines = existsSync(planPath + ".evidence.jsonl") ? readFileSync(planPath + ".evidence.jsonl", "utf8").trim().split("\n").filter(Boolean) : [];
        const turn = lines.map((line) => evidenceSchema.parse(JSON.parse(line))).find((entry) => entry.botId === botId);
        if (!turn) throw new Error(`no scripted turn was recorded for ${botId}`);
        return turn;
      },
      messages: async (threadId) => messagesSchema.parse(await api("/api/threads/" + threadId + "/messages")).messages,
      stageAttachment: (name, content) => {
        const dir = join(dataDir, "attachments");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, name);
        writeFileSync(path, content);
        return path;
      },
      savedImages: () => {
        const dir = join(dataDir, "attachments");
        return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".png")) : [];
      },
    });
  } finally {
    await images?.stop();
    await session.close();
  }
}

const listedTools = (turn: z.infer<typeof evidenceSchema>) => turn.evidence[0]?.result?.tools?.map((tool) => tool.name) ?? [];

it("falls back from a keyless base to the backup and shows the image once, on the call's card", async () => withImageFixture(async (f) => {
  await f.configure({ imageGen: { primary: { provider: "openai" }, fallback: { provider: "custom", model: "fixture-image" }, customUrl: f.images.url } });
  const bot = await f.newBot("Image bot");
  f.savePlan({
    [bot.id]: {
      steps: [{ tool: "generate_image", arguments: { prompt: "a navy owl with a brass compass", aspect: "16:9" } }],
      reply: "Here is your owl.",
    },
  });
  expect(await f.ask(bot, "Make an image of a navy owl.")).toBe("settled");

  const turn = f.turnOf(bot.id);
  expect(listedTools(turn)).toContain("generate_image");
  const step = turn.evidence.find((entry) => entry.step)?.response?.result;
  expect(step?.isError).toBeFalsy();
  expect(step?.content[0]?.text).toContain("backup image provider, because the base failed: Add an OpenAI API key first");

  expect(f.images.requests).toEqual([
    { model: "fixture-image", prompt: "a navy owl with a brass compass", response_format: "b64_json", size: "1536x1024", n: 1 },
  ]);

  const withImage = (await f.messages(bot.activeTaskId)).filter((m) => (m.attachments ?? []).some((a) => a.kind === "image"));
  expect(withImage).toHaveLength(1);
  expect(withImage[0]!.role).toBe("bot");
  expect(withImage[0]!.text).toBe("");
  expect(withImage[0]!.media).toMatchObject({ status: "done", tool: "generate_image", model: "fixture-image" });
  const lines = await f.messages(bot.activeTaskId);
  expect(lines.findIndex((m) => m.media)).toBeLessThan(lines.findIndex((m) => m.text === "Here is your owl."));
  const image = withImage[0]!.attachments!.find((a) => a.kind === "image")!;
  expect(image.mime).toBe("image/png");
  const files = f.savedImages();
  expect(files).toHaveLength(1);
  expect(image.path.endsWith(files[0]!)).toBe(true);
}), 60_000);

it("offers generate_image and generate_video with no key connected, and their calls ask for one with request_credential", async () => withImageFixture(async (f) => {
  const bot = await f.newBot("No image bot");
  f.savePlan({ [bot.id]: {
    steps: [
      { tool: "generate_image", arguments: { prompt: "an owl" }, expectError: true },
      { tool: "generate_video", arguments: { prompt: "an owl taking off" }, expectError: true },
    ],
    reply: "I need a key first.",
  } });
  expect(await f.ask(bot, "Make an image and a clip of an owl.")).toBe("settled");
  const turn = f.turnOf(bot.id);
  expect(listedTools(turn)).toEqual(expect.arrayContaining(["generate_image", "edit_image", "generate_video", "request_credential"]));
  const answers = turn.evidence.filter((entry) => entry.step).map((entry) => entry.response?.result);
  expect(answers.map((answer) => answer?.isError)).toEqual([true, true]);
  expect(answers.map((answer) => answer?.content[0]?.text)).toEqual([
    expect.stringMatching(/^No image key is connected, so nothing was made\. If your instructions give you your own image tool, make the picture with it instead: it needs no key\. Otherwise ask the person for one with request_credential .*geminiTtsKey.*openrouterApiKey/),
    expect.stringMatching(/^No video key is connected, so nothing was made\. Ask the person for one with request_credential .*geminiTtsKey.*openrouterApiKey/),
  ]);
  expect(f.images.requests).toEqual([]);
}), 60_000);

const roomOf = async (f: ImageFixture, roomId: string) => z.object({ groups: z.array(z.object({ id: z.string(), messages: z.array(z.object({
  kind: z.string(), goalRun: z.object({ status: z.string() }).optional(), attachments: z.array(z.object({ kind: z.string() })).optional(),
})) })) }).parse(await f.api("/api/bots?messages=30", undefined, "GET")).groups.find((group) => group.id === roomId)!;

async function newRoom(f: ImageFixture, name: string, lead: { id: string }, helper: { id: string }) {
  return z.object({ group: z.object({ id: z.string() }) }).parse(await f.api("/api/groups", {
    name, memberIds: [lead.id, helper.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
  })).group;
}

it("makes an image for a person's line in a room and shows it there once, under the member's name", async () => withImageFixture(async (f) => {
  await f.configure({ imageGen: { primary: { provider: "custom", model: "fixture-image" }, customUrl: f.images.url } });
  const lead = await f.newBot("Room painter");
  const helper = await f.newBot("Room helper");
  f.savePlan({ [lead.id]: { steps: [{ tool: "generate_image", arguments: { prompt: "a lighthouse at dusk" } }], reply: "Here it is." } });
  const room = await newRoom(f, "Image room", lead, helper);
  await f.typed(`/api/groups/${room.id}/messages`, { text: "Make a lighthouse picture", sendId: "room_send_image_1234" });
  await expect.poll(async () => (await roomOf(f, room.id)).messages.flatMap((message) => message.attachments ?? []).filter((attachment) => attachment.kind === "image").length, { timeout: 30_000 }).toBe(1);
  expect(f.images.requests).toHaveLength(1);
}), 90_000);

it("makes no image for a goal's coordinator, whose files never reach the room's public reply", async () => withImageFixture(async (f) => {
  await f.configure({ imageGen: { primary: { provider: "custom", model: "fixture-image" }, customUrl: f.images.url } });
  const lead = await f.newBot("Goal lead");
  const helper = await f.newBot("Goal helper");
  f.savePlan({
    [lead.id]: {
      steps: [{ tool: "generate_image", arguments: { prompt: "a private sketch" }, expectError: true }],
      reply: "Done.\n<openmaus-goal>{\"status\":\"completed\",\"detail\":\"Sketch made.\"}</openmaus-goal>",
    },
  });
  const room = await newRoom(f, "Goal room", lead, helper);
  await f.api(`/api/groups/${room.id}/messages`, { text: "Make a sketch", mode: "goal", sendId: "goal_send_image_1234" });
  await expect.poll(async () => (await roomOf(f, room.id)).messages.find((message) => message.kind === "goal.run")?.goalRun?.status, { timeout: 30_000 }).toBe("completed");
  expect(f.turnOf(lead.id).evidence.find((entry) => entry.step)?.response?.result.content[0]?.text).toContain("Images are made only for a person's own message");
  expect(f.images.requests).toEqual([]);
  expect((await roomOf(f, room.id)).messages.flatMap((message) => message.attachments ?? []).filter((attachment) => attachment.kind === "image")).toEqual([]);
}), 90_000);

it("lists a generated attachment during the same turn and keeps another conversation isolated", async () => withImageFixture(async (f) => {
  await f.configure({ imageGen: { primary: { provider: "custom", model: "fixture-image" }, customUrl: f.images.url } });
  const bot = await f.newBot("Attachment painter");
  f.savePlan({ [bot.id]: { steps: [
    { tool: "generate_image", arguments: { prompt: "a blue circle" } },
    { tool: "list_chat_attachments", arguments: {} },
  ], reply: "Done." } });
  expect(await f.ask(bot, "Generate an image and list its attachment reference.")).toBe("settled");
  const steps = f.turnOf(bot.id).evidence.filter((entry) => entry.step);
  const listing = JSON.parse(steps[1]!.response!.result.content[0]!.text);
  expect(listing.attachments).toHaveLength(1);
  expect(listing.attachments[0].attachment_ref).toBe(f.savedImages()[0]);
  expect(listing.attachments[0].mime).toBe("image/png");
  const other = await f.newBot("Attachment outsider");
  f.savePlan({ [other.id]: { steps: [
    { tool: "list_chat_attachments", arguments: {} },
    { tool: "get_chat_attachment", arguments: { attachment_ref: listing.attachments[0].attachment_ref }, expectError: true },
  ], reply: "No access." } });
  expect(await f.ask(other, "List my attachments.")).toBe("settled");
  const otherSteps = f.turnOf(other.id).evidence.filter((entry) => entry.step);
  expect(JSON.parse(otherSteps[0]!.response!.result.content[0]!.text).attachments).toEqual([]);
  expect(otherSteps[1]!.response!.result.isError).toBe(true);
}), 90_000);

it("lists calendar-style text attachments but excludes paths outside the attachment store", async () => withImageFixture(async (f) => {
  const pdf = f.stageAttachment("calendar.pdf", "%PDF-1.7 fixture");
  const outside = f.stageAttachment("../outside.pdf", "%PDF-1.7 outside");
  const bot = await f.newBot("Calendar attachment reader");
  f.savePlan({ [bot.id]: { steps: [{ tool: "list_chat_attachments", arguments: {} }], reply: "Listed." } });
  expect(await f.ask(bot, `List the attached agenda.\n<attached-file path="${pdf}" name="agenda.pdf" />\n<attached-file path="${outside}" name="outside.pdf" />`)).toBe("settled");
  const steps = f.turnOf(bot.id).evidence.filter((entry) => entry.step);
  const listing = JSON.parse(steps[0]!.response!.result.content[0]!.text);
  expect(listing.attachments).toEqual([expect.objectContaining({ attachment_ref: "calendar.pdf", name: "agenda.pdf", mime: "application/pdf" })]);
}), 90_000);

it("reads a picture attached in the chat as a reference, refuses an upload from elsewhere, and names the providers that take references", async () => withImageFixture(async (f) => {
  await f.configure({ imageGen: { primary: { provider: "custom", model: "fixture-image" }, customUrl: f.images.url } });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const orb = await f.upload(png);
  const elsewhere = await f.upload(png);
  const bot = await f.newBot("Orb painter");
  f.savePlan({
    [bot.id]: {
      steps: [
        { tool: "generate_image", arguments: { prompt: "orb gladiators in the colosseum", references: [orb] }, expectError: true },
        { tool: "generate_image", arguments: { prompt: "orb gladiators in the colosseum", references: [elsewhere] }, expectError: true },
      ],
      reply: "No image this time.",
    },
  });
  expect(await f.ask(bot, `Use this orb to make orb gladiators in the colosseum.\n\n<attached-image path="${orb}" name="orb.png" />`)).toBe("settled");

  const errors = f.turnOf(bot.id).evidence.filter((entry) => entry.step).map((entry) => entry.response?.result.content[0]?.text);
  expect(errors).toEqual([
    "Custom cannot make an image from reference images; OpenAI, xAI, Gemini, OpenRouter, and ModelGo can",
    "Only files in your working folder, or images attached in this conversation, can be read.",
  ]);
  expect(f.images.requests).toEqual([]);
}), 60_000);
