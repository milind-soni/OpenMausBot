// The voice is a loopback Chatterbox stub, or the Mac's own `say`, so no paid service is reached.
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { wavBytes } from "./testing/audio-fixtures.ts";
import { readWav } from "./tts/deepseek.ts";
import { listSystemVoices } from "./tts/system-voices.ts";

const execFileAsync = promisify(execFile);
const botSchema = z.object({ bot: z.object({ id: z.string(), activeTaskId: z.string() }) });
const evidenceSchema = z.object({
  botId: z.string(),
  evidence: z.array(z.object({
    step: z.unknown().optional(),
    result: z.object({ tools: z.array(z.object({ name: z.string() })).optional() }).optional(),
    response: z.object({ result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }) }).optional(),
  })),
});
const messagesSchema = z.object({ messages: z.array(z.object({ role: z.string(), attachments: z.array(z.unknown()).optional() })) });

/** Runs one scripted generate_speech call in a person's chat turn, and answers what the bot was told. */
async function speakInATurn(tts: Record<string, unknown>, text: string) {
  const session = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } });
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url);
  const planPath = join(session.info.dataDir, "room-plan.json");
  try {
    await api("/api/config", { tts }, "PUT");
    const bot = botSchema.parse(await cli("new-bot", "--name", "Voiceover bot")).bot;
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [{ tool: "generate_speech", arguments: { text, save_as: "audio/b1.mp3" } }], reply: "Voiceover ready." } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Voice the first beat.");
    await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30");
    const turn = readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => evidenceSchema.parse(JSON.parse(line))).find((entry) => entry.botId === bot.id);
    const saved = (readdirSync(session.info.dataDir, { recursive: true }) as string[]).filter((path) => path.endsWith(join("audio", "b1.wav")));
    return {
      listed: turn?.evidence[0]?.result?.tools?.map((tool) => tool.name) ?? [],
      answer: turn?.evidence.find((entry) => entry.step)?.response?.result,
      files: saved.map((path) => readFileSync(join(session.info.dataDir, path))),
      attachments: messagesSchema.parse(await api(`/api/threads/${bot.activeTaskId}/messages`, undefined, "GET")).messages.flatMap((message) => message.attachments ?? []),
    };
  } finally {
    await session.close();
  }
}

it("saves a ready bot's speech in its working folder with the length measured from the audio, and attaches nothing", async () => {
  const seen: Array<{ input: string; voice: string }> = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw) as { input: string; voice: string };
      seen.push({ input: body.input, voice: body.voice });
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(wavBytes(1.25));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  try {
    const address = stub.address() as { port: number };
    const turn = await speakInATurn({ provider: "chatterbox", baseUrl: `http://127.0.0.1:${address.port}`, voice: "voice-a" }, "Meet the owl that keeps your keys.");
    expect(turn.listed).toContain("generate_speech");
    expect(turn.answer).toEqual({ isError: false, content: [{ text: "Saved audio/b1.wav (1.25 s), spoken with your Chatterbox voice." }] });
    expect(seen).toEqual([{ input: "Meet the owl that keeps your keys.", voice: "voice-a" }]);
    expect(turn.files).toEqual([wavBytes(1.25)]);
    expect(turn.attachments).toEqual([]);
  } finally {
    stub.close();
  }
}, 90_000);

it.runIf(process.platform === "darwin")("measures what the Mac's own voice really said", async ({ skip }) => {
  const [voice] = await listSystemVoices((file, args) => execFileAsync(file, args, { timeout: 30_000 }));
  if (!voice) return skip("this Mac lists no system voices");
  const turn = await speakInATurn({ provider: "system", voice: voice.id }, "This line is spoken by the computer, and its length is read from the file.");
  const said = /^Saved audio\/b1\.wav \((\d+\.\d\d) s\), spoken with your system voice\.$/.exec(turn.answer?.content[0]?.text ?? "");
  expect(said, turn.answer?.content[0]?.text).not.toBeNull();
  expect(turn.files).toHaveLength(1);
  expect(Number(said![1])).toBeCloseTo(readWav(turn.files[0]!)!.seconds, 2);
  expect(Number(said![1])).toBeGreaterThan(2);
}, 90_000);
