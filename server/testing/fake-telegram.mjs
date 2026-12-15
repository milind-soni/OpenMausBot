import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const dir = process.env.OMB_DATA_DIR;
if (!dir || dir !== process.env.HOME || process.env.OMB_TEST_TELEGRAM !== "1") throw new Error("Isolated Telegram fixture required");
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith("https://api.telegram.org/")) return original(input, init);
  if (url.endsWith("/photos/fixture.png")) {
    return new Response(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a4sAAAAASUVORK5CYII=", "base64"));
  }
  const method = url.split("/").at(-1);
  const body = JSON.parse(init.body);
  const ok = result => Response.json({ ok: true, result });
  switch (method) {
    case "getFile": return ok({ file_path: "photos/fixture.png" });
    case "getMe": return ok({ username: "FixtureMausBot", is_bot: true });
    case "getWebhookInfo": return ok({ url: "" });
    case "getUpdates": {
      await sleep(50, undefined, { signal: init.signal });
      const file = join(dir, "telegram-inbox.json");
      const updates = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      return ok(updates.filter(item => item.update_id >= body.offset).slice(0, body.limit));
    }
    case "sendChatAction":
    case "sendMessage":
      appendFileSync(join(dir, "telegram-outbox.jsonl"), JSON.stringify(body) + "\n");
      return ok(true);
    default: throw new Error("Unexpected Telegram method");
  }
};
