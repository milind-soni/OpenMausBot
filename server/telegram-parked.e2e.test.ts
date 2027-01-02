import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hostTimeout } from "./testing/host-timeout.ts";
import type { TelegramStatus } from "../shared/telegram.ts";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("delivers a delegated Telegram answer while a later question remains parked", async () => {
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_TELEGRAM: "1" },
    undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const api = async (body?: unknown, status = 200) => {
    const res = await fetch(url + "/api/telegram", {
      method: body === null ? "DELETE" : body ? "POST" : "GET",
      headers: { origin: url, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await res.json() as TelegramStatus;
    expect(res.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const inbox = join(dataDir, "telegram-inbox.json"), outbox = join(dataDir, "telegram-outbox.jsonl");
  const sent = () => existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const send = (...updates: unknown[]) => writeFileSync(inbox, JSON.stringify(updates));
  const update = (update_id: number, text: string, id = 123, type = "private") => ({
    update_id, message: { chat: { type, id }, from: { id, username: "owner", is_bot: false }, date: Math.floor(Date.now() / 1000), text },
  });
  try {
    expect(await api()).toEqual({ state: "off" });
    const token = "123456789:abcdefghijklmnopqrstuvwxyz123456789";
    const link = await api({ action: "connect", token });
    expect(link.state).toBe("pairing");
    expect(JSON.stringify(link)).not.toContain(token);
    const start = "/start " + new URL(link.startUrl!).searchParams.get("start");
    send(update(1, start, 444, "group"), update(2, start));
    await expect.poll(() => sent()[0]?.text).toMatch(/pairing code is \d{6}/);
    const code = sent()[0].text.match(/\d{6}/)[0];
    expect(await api({ action: "pair", code: "000000" }, 400)).toEqual({ error: "code" });
    const paired = await api({ action: "pair", code });
    expect(paired).toMatchObject({ state: "connected", account: "@owner" });
    expect(paired).not.toHaveProperty("code");
    expect(paired).not.toHaveProperty("startUrl");
    expect(readFileSync(join(dataDir, "telegram.json.enc")).includes(token)).toBe(false);

    const response = await fetch(url + "/api/bots");
    expect(response.ok).toBe(true);
    const { bots } = await response.json() as { bots: { id: string; defaultBot?: boolean }[] };
    const chief = bots.find(bot => bot.defaultBot);
    if (!chief) throw new Error("Missing default bot in Telegram fixture");
    const { bot: lead } = await runControlOmb(["new-bot", "--name", "Reviewer", "--section", "Engineering"], { env: { OPENMAUSBOT_URL: url } }) as { bot: { id: string } };
    const gate = join(dataDir, "release-review");
    const evidence = join(dataDir, "room-plan.json.evidence.jsonl");
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { turns: [
        { steps: [{ arguments: { bot_ids: [lead.id], message: "Review the export" } }], reply: "Assigned review" },
        { steps: [{ server: "ogb", tool: "ask_user", arguments: { question: "Which folder?" } }], reply: "Waiting for input" },
        { reply: "Export verified" },
      ] },
      [lead.id]: { gateFile: gate, reply: "Review passed" },
    }));
    send(update(3, "Please delegate the export review"));
    await expect.poll(() => existsSync(evidence) && readFileSync(evidence, "utf8").includes(lead.id), { timeout: 45000 }).toBe(true);
    send(update(4, "Ask me which folder to use"));
    await expect.poll(() => sent().some(row => row.text?.includes("needs your input")), { timeout: 45000 }).toBe(true);
    expect(sent().some(row => row.text?.includes("Export verified"))).toBe(false);
    writeFileSync(gate, "done");
    await expect.poll(() => sent().some(row => row.text?.includes("Export verified")), { timeout: 45000 }).toBe(true);
    expect(sent().some(row => row.text?.includes("No answer was available"))).toBe(false);
  } finally { await fixture.close(); }
}, hostTimeout(150_000));
