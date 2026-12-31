// What the tests of a move of everything share about bots that lived on My Cloud and came back to this computer: making one,
// what each side has of it, and where it lives.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { CloudSendFixture } from "./cloud-send-fixture.ts";

export type Side = CloudSendFixture["local"];
export type Bot = { id: string; name: string; threadId: string; soul?: string; title?: string; hidden?: boolean; chiefOfStaff?: boolean; movedTo?: { state: string; back?: boolean; team: { id: string } } };

export function cameBackHelpers(fx: () => CloudSendFixture) {
  const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
  const journal = () => (existsSync(fx().journalFile) ? JSON.parse(readFileSync(fx().journalFile, "utf8")) as { phase: string; lines?: Array<{ id: string }>; version?: string } | null : null);
  const file = (side: "desktop" | "cloud", bot: Bot, name: string) => join(fx().root, side, ".openmausbot", "workspaces", bot.id, name);
  const texts = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body.messages as Array<{ role: string; text?: string }>).filter((row) => row.role === "user").map((row) => row.text);
  async function says(side: Side, bot: Bot, text: string) {
    expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(async () => { const seen = await botOn(side, bot.id) as Bot & { busy?: boolean; activity?: string }; return !seen.busy && seen.activity !== "working"; }, { timeout: 60_000, interval: 100 }).toBe(true);
  }

  /** A bot that worked on My Cloud for a while and came back here, where it went on. */
  async function cameBack(name: string) {
    const made = await fx().local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    expect(made.body.bot, JSON.stringify(made)).toBeTruthy();
    const bot = made.body.bot as Bot;
    expect((await fx().local("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}.` })).status).toBe(200);
    mkdirSync(file("desktop", bot, ""), { recursive: true });
    writeFileSync(file("desktop", bot, "notes.md"), "first\n");
    writeFileSync(file("desktop", bot, "plan.md"), "first plan\n");
    await fx().call("cloud-send:move-bots", "local", [bot.id]);
    await expect.poll(async () => (await botOn(fx().local, bot.id))?.movedTo?.state, { timeout: 120_000, interval: 100 }).toBe("moved");
    expect((await fx().onCloud("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}, on My Cloud.`, title: "Reporter" })).status).toBe(200);
    await says(fx().onCloud, bot, "Said on My Cloud.");
    writeFileSync(file("cloud", bot, "plan.md"), "plan from My Cloud\n");
    await fx().call("place-move:start", "local", bot.id, "computer");
    await expect.poll(() => fx().placeMove.views().find((view) => view.bot.id === bot.id)?.state, { timeout: 120_000, interval: 100 }).toBe("done");
    expect((await fx().local("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}, back home.` })).status).toBe(200);
    await says(fx().local, bot, "Said here since.");
    writeFileSync(file("desktop", bot, "notes.md"), "newest, from here\n");
    expect(readFileSync(file("desktop", bot, "plan.md"), "utf8"), "what it did on My Cloud came with it").toBe("plan from My Cloud\n");
    writeFileSync(file("desktop", bot, "plan.md"), "newest plan, from here\n");
    return bot;
  }

  const said = () => `${JSON.stringify(journal())}\n${fx().logs().split("\n").filter((line) => line.startsWith("[main")).join("\n")}`;
  async function until(phase: string) {
    for (let round = 0; round < 400 && journal()?.phase !== phase; round++) { await fx().oneHome.kick(); if (journal()?.phase !== phase) await new Promise((resolve) => setTimeout(resolve, 500)); }
    expect(journal()?.phase, said()).toBe(phase);
  }
  const frozen = async () => (await fx().local("GET", "/api/move/freeze")).body.frozen as boolean;
  /** Where the bot takes turns: here unless frozen or gone, and on My Cloud unless it is a line or held there. */
  async function livesAt(bot: Bot) {
    const [here, there] = [await botOn(fx().local, bot.id), await botOn(fx().onCloud, bot.id)];
    return [...(here && !here.movedTo && !(await frozen()) ? ["here"] : []), ...(there && !there.movedTo ? ["My Cloud"] : [])];
  }
  async function expectWhole(bot: Bot) {
    const there = (await botOn(fx().onCloud, bot.id))!;
    expect({ hidden: there.hidden === true, line: there.movedTo ?? null }, said()).toEqual({ hidden: false, line: null });
    expect(there).toMatchObject({ soul: `You are ${bot.name}, back home.`, title: "Reporter" });
    expect(await texts(fx().onCloud, bot)).toEqual(["Said on My Cloud.", "Said here since."]);
    expect(readFileSync(file("cloud", bot, "notes.md"), "utf8")).toBe("newest, from here\n");
  }
  const later = { type: "interval", everyMinutes: 1_440, anchorAt: Date.now() + 2 * 86_400_000 };
  async function routine(bot: Bot, name: string) {
    const made = (await fx().local("POST", "/api/routines", { name, prompt: "Say hello.", botId: bot.id, schedule: later, durationMinutes: 15 }));
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  }
  const switches = async (side: Side) => ((await side("GET", "/api/routines")).body.routines as Array<{ name: string; enabled: boolean }>).map((one) => [one.name, one.enabled]).sort();
  /** An app from before this one: it sees no line on My Cloud, so its move writes into one that stays hidden. */
  const olderApp = () => { fx().intercept = (url, init) => (new URL(url).pathname === "/api/bots" && (init.method ?? "GET") === "GET" ? Response.json({ bots: [] }) : null); };
  return { botOn, journal, file, texts, says, cameBack, said, until, frozen, livesAt, expectWhole, routine, switches, olderApp };
}
