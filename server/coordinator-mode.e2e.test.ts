// "Chief coordinates" on a real server with the scripted engine: the tool calls are scripted, so this proves the server's rule
// and the instructions it sends, not that a model follows them.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

it("refuses bot to bot, passes bot to Chief and Chief to bot, and leaves the person free to write to any bot", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const chief = (await cli("new-bot", "--name", "Chief")).bot;
    const scout = (await cli("new-bot", "--name", "Scout", "--section", "Sales")).bot;
    const mira = (await cli("new-bot", "--name", "Mira", "--section", "Sales")).bot;
    await api(`/api/bots/${chief.id}`, { chiefOfStaff: true }, "PATCH");

    const planPath = join(session.info.dataDir, "room-plan.json");
    const ask = (key: string, to: string, expectError = false) => ({
      key, match: [`${key}-JOB`], steps: [{ arguments: { bot_ids: [to], message: `${key}-ASK: the price list`, reply: "none" }, ...(expectError ? { expectError } : {}) }], reply: `${key}: done.`,
    });
    writeFileSync(planPath, JSON.stringify({
      [scout.id]: { script: [ask("OPEN", mira.id), ask("DIRECT", mira.id, true), ask("REPORT", chief.id), { key: "WORK", match: ["ASSIGN-ASK"], reply: "WORK: the price list is ready." }] },
      [chief.id]: { script: [ask("ASSIGN", scout.id), { key: "HEARD", match: ["REPORT-ASK"], reply: "HEARD." }] },
      [mira.id]: { script: [{ key: "HEARD", match: ["OPEN-ASK"], reply: "HEARD." }, { key: "PERSON", match: ["PERSON-JOB"], reply: "PERSON: hello, I am Mira." }] },
    }));
    const turns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const turn = (botId: string, key: string) => turns().find((entry) => entry.botId === botId && entry.planKey === key);
    const result = (botId: string, key: string): string => JSON.stringify(turn(botId, key)?.evidence.find((entry: any) => entry.step)?.response.result ?? null);
    const ran = (botId: string) => turns().filter((entry) => entry.botId === botId).map((entry) => entry.planKey);
    const said = async (threadId: string, text: string) => ((await api(`/api/threads/${threadId}/messages`)).messages as any[]).some((row) => row.text === text);
    const tell = async (bot: any, key: string, done = `${key}: done.`) => {
      await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", `${key}-JOB: get the price list`);
      await expect.poll(() => said(bot.activeTaskId, done), { timeout: 30_000 }).toBe(true);
    };

    await tell(scout, "OPEN");
    await expect.poll(() => ran(mira.id), { timeout: 20_000 }).toEqual(["HEARD"]);

    const saved = await api("/api/sidebar-sections/coordination", { reach: "chiefs", coordinator: true, enabled: false, mode: "all" }, "PUT");
    expect(saved.coordination).toEqual({ reach: "chiefs", coordinator: true, enabled: false, mode: "all" });
    const olderApp = await api("/api/sidebar-sections/coordination", { enabled: false, mode: "all" }, "PUT");
    expect(olderApp.departmentMeta.coordination, "an app that does not know the choice leaves it on").toMatchObject({ reach: "chiefs", coordinator: true });

    await tell(scout, "DIRECT");
    expect(result(scout.id, "DIRECT")).toContain("Mira isn't a Chief, and on this team bots hand work only to a Chief, so nothing was sent. Hand it to Chief instead");
    const told = String(turn(scout.id, "DIRECT").system);
    expect(told, "a department bot is told to go through its Chief").toContain("the only bots you can reach are the Chiefs");
    expect(told).not.toContain("You can reach every other bot");
    expect(told).not.toContain(`[id: ${mira.id}]`);

    await tell(scout, "REPORT");
    expect(result(scout.id, "REPORT")).toContain('"isError":false');
    await expect.poll(() => ran(chief.id), { timeout: 20_000 }).toContain("HEARD");
    await tell(chief, "ASSIGN");
    expect(result(chief.id, "ASSIGN")).toContain('"isError":false');
    expect(String(turn(chief.id, "ASSIGN").system), "the Chief is told to give out work, not do it").toContain("Do not do a teammate's work yourself");
    await expect.poll(() => ran(scout.id), { timeout: 20_000 }).toContain("WORK");
    expect(ran(mira.id), "nothing reached Mira from another bot").toEqual(["HEARD"]);

    await cli("send", "--bot", mira.id, "--task", mira.activeTaskId, "--text", "PERSON-JOB: who are you?");
    await expect.poll(() => said(mira.activeTaskId, "PERSON: hello, I am Mira."), { timeout: 30_000 }).toBe(true);

    await api("/api/sidebar-sections/coordination", { reach: "open", coordinator: false, enabled: false, mode: "all" }, "PUT");
    expect((await api("/api/sidebar-sections/meta", undefined, "GET")).coordination).toEqual({ reach: "open", enabled: false, mode: "all" });
  } finally {
    await session.close();
  }
}, 180_000);
