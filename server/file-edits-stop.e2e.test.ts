// A file the person saved by hand rides the next send as context; it must not turn their typed stop into an app's message.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

it("a typed stop still stops the running turn while a hand-edit notice is waiting to be told", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const { dataDir } = session.info;
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  const busy = async (id: string) => (await api("/api/bots?messages=0", undefined, "GET")).bots.find((bot: any) => bot.id === id).busy;
  const gate = join(dataDir, "may-finish");
  try {
    const bot = (await cli("new-bot", "--name", "Writer", "--section", "Team")).bot;
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { gateFile: gate, reply: "Done" } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "A long job.");
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(true);
    // What a hand save leaves behind for the conversation's next send (server/file-edits.ts).
    mkdirSync(join(dataDir, "file-edits", bot.activeTaskId), { recursive: true });
    writeFileSync(join(dataDir, "file-edits", bot.activeTaskId, "untold.json"), JSON.stringify({ "/work/report.md": { shown: "/work/report.md", at: 1 } }));

    await api(`/api/bots/${bot.id}/messages`, { text: "stop", threadId: bot.activeTaskId });
    await expect.poll(() => busy(bot.id), { timeout: 3_000, interval: 50 }).toBe(false);
    // The stop never reached the bot, so the notice still waits for its next send.
    expect(existsSync(join(dataDir, "file-edits", bot.activeTaskId, "untold.json"))).toBe(true);
  } finally {
    writeFileSync(gate, "finish");
    await session.close();
  }
}, 90_000);
