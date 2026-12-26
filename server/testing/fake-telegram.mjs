import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { plainOggOpus } from "../../shared/ogg-opus.ts";

const dir = process.env.OMB_DATA_DIR;
if (!dir || (dir !== process.env.HOME && dir !== join(process.env.HOME, ".openmausbot")) || process.env.OMB_TEST_TELEGRAM !== "1") throw new Error("Isolated Telegram fixture required");
const voiceNote = readFileSync(new URL("./telegram-tone.ogg", import.meta.url));
const plainNote = Buffer.from(plainOggOpus(voiceNote, 120));
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === "https://api.fish.audio/v1/asr") {
    const audio = init.body.get("audio");
    if (audio.type !== "audio/ogg" || !plainNote.equals(Buffer.from(await audio.arrayBuffer()))) throw new Error("Expected the voice note's sound in a plain file");
    return Response.json({ text: "synthetic spoken question" });
  }
  if (url === "https://api.fish.audio/v1/tts") return new Response(Buffer.from("synthetic MP3"), { headers: { "content-type": "audio/mpeg" } });
  if (url.endsWith("/voice/fixture.oga") && url.startsWith("https://api.telegram.org/")) return new Response(voiceNote);
  if (!url.startsWith("https://api.telegram.org/")) return original(input, init);
  if (url.endsWith("/photos/fixture.png")) {
    return new Response(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a4sAAAAASUVORK5CYII=", "base64"));
  }
  const method = url.split("/").at(-1);
  const body = init.body instanceof FormData ? { chat_id: Number(init.body.get("chat_id")), bytes: init.body.get("voice")?.size } : JSON.parse(init.body);
  const ok = result => Response.json({ ok: true, result });
  switch (method) {
    case "getChatMember": return ok({ status: body.chat_id === -99 ? "member" : "administrator" });
    case "getFile": return ok({ file_path: body.file_id === "tone" ? "voice/fixture.oga" : "photos/fixture.png" });
    case "getMe": return ok({ id: 4567, username: "FixtureMausBot", is_bot: true });
    case "getWebhookInfo": return ok({ url: "" });
    case "getUpdates": {
      await sleep(50, undefined, { signal: init.signal });
      const file = join(dir, "telegram-inbox.json");
      const updates = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      return ok(updates.filter(item => item.update_id >= body.offset).slice(0, body.limit));
    }
    case "sendRichMessage":
      appendFileSync(join(dir, "telegram-outbox.jsonl"), JSON.stringify({ ...body, text: body.rich_message.markdown }) + "\n");
      return ok(true);
    case "sendMessageDraft": return ok(true);
    case "sendVoice":
    case "sendChatAction":
    case "sendMessage":
      appendFileSync(join(dir, "telegram-outbox.jsonl"), JSON.stringify(body) + "\n");
      return ok(true);
    default: throw new Error("Unexpected Telegram method");
  }
};
