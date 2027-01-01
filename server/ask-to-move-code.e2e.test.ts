// The Git project a bot works in, when its person says yes on the card in the chat: it goes along only as the card said,
// also when the app is killed while the bot still answers; promised and no longer able to, nothing moves and the card says
// why. This computer, My Cloud, a server of the person's own and a computer at home, each a server with main's own wiring
// (scripts/testing/cloud-send-fixture.ts), and real repositories. Disposable homes; no network.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { shownFolder } from "../electron/move-lending.mjs";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type AddedServer, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { MoveAskCard } from "../shared/move-ask.ts";
import { commit, digest, PLAIN_GIT, put, repository, run, state } from "./move-code/testing.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; threadId: string; name: string; cwd?: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string } };
type Row = { role: string; kind?: string; text?: string; card?: { requestId?: string; options: string[]; subtitle?: string; moveAsk?: MoveAskCard } };
type Code = { goes: boolean; lines: string[]; said?: string[] } | null;

const ON = "Carrying on over here.";
let fx: CloudSendFixture, server: AddedServer, home: AddedServer, serverKey = "", homeKey = "", release = "";
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const rows = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const card = async (side: Side, bot: Bot) => (await rows(side, bot)).findLast((row) => row.card?.moveAsk)?.card;
const wentOn = async (side: Side, bot: Bot) => (await rows(side, bot)).filter((row) => row.role === "bot" && row.kind === "text" && row.text?.includes(ON)).length;
const named = (folder: string) => shownFolder(folder, homedir());
/** A bot of this computer with a project that has uncommitted edits, asked in chat to move while it still works. */
async function asked(name: string) {
  const src = repository(join(fx.root, "projects", name.toLowerCase()));
  put(src, "a.txt", "edited\n"); put(src, "new.txt", "new\n");
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src })).status).toBe(200);
  rmSync(release, { force: true });
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text: "SLOWLY: carry on over there.", threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
  await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 60_000, interval: 50 }).toBe("asking");
  return { bot, src };
}
/** What the card shows of the project, read the way its page reads it. */
const shown = async (bot: Bot, key: string): Promise<Code> => {
  if (key !== "cloud") return (await fx.call<{ code: Code }>("place-move:facts", "local", bot.id, key)).code;
  const { goes, lines, said } = await fx.call<{ goes: number; lines: string[]; said?: string[] }>("cloud-send:move-code", "local", [bot.id]);
  return { goes: goes > 0, lines, ...(said ? { said } : {}) };
};
/** Move, with the words of the project the card showed. */
const yes = async (bot: Bot, key: string, code: Code) => fx.call("place-move:ask", "local", { id: (await card(fx.local, bot))!.requestId!, botId: bot.id, bot: bot.name, code: code?.goes ? code.said : null }, key);
const goes = (folder: string) => `The code in ${named(folder)} goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.`;

beforeAll(async () => {
  release = join(process.env.TMPDIR ?? "/tmp", `omb-ask-code-${process.pid}`);
  writeFileSync(`${release}-calls.json`, JSON.stringify({ "you now run on": [], "SLOWLY": [{ name: "ask_to_move", server: "agents", input: { note: "Finish chapter four." } }, { name: "Bash", input: { command: "sleep" }, hold: true, release }] }));
  writeFileSync(`${release}-replies.json`, JSON.stringify({ "you now run on": ON }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(`${release}-calls.json`)}; process.env.FAKE_CLAUDE_MARKER_REPLIES = ${JSON.stringify(`${release}-replies.json`)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-ask-code-${Date.now()}`, env: { ...PLAIN_GIT, OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  await fx.call("one-home:keep-set", "local", true);
  server = await fx.addServer("Studio server", { engine });
  home = await fx.addServer("Mac mini", { computer: true, engine });
  const keyOf = async (base: string) => ownPlaceKey(((await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string }).environmentId);
  [serverKey, homeKey] = [await keyOf(server.base), await keyOf(home.base)];
  await fx.placesKnown();
}, hostTimeout(240_000));
afterEach((context) => { writeFileSync(release, ""); if (context.task.result?.state === "fail") console.log(fx.logs().slice(-6000)); });
afterAll(async () => { await fx?.close(); for (const end of ["", "-calls.json", "-replies.json"]) rmSync(`${release}${end}`, { force: true }); });

it("said yes to, the project goes to a server and to My Cloud, though the app is killed while the bot still answers", async () => {
  for (const [name, key, side] of [["Ada", serverKey, server.as], ["Bo", "cloud", fx.onCloud]] as const) {
    const { bot, src } = await asked(name), was = state(src), before = digest(src);
    const said = await shown(bot, key);
    expect(said, name).toMatchObject({ goes: true, lines: [goes(src)] });
    expect(await yes(bot, key, said)).toEqual({ accepted: true });
    expect((await card(fx.local, bot))!.moveAsk!.state).toBe("waiting");
    // Killed: the reply under way ends with the server, and what the page last showed is only in the journal now.
    await fx.relaunch({ kill: true });
    writeFileSync(release, "");
    await fx.oneHome.kick();
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
    const there = (await botOn(side, bot.id))!;
    expect(live(there), name).toBe(true);
    expect(there.cwd, name).toMatch(new RegExp(`${bot.id}[\\\\/]moved-projects[\\\\/]${name.toLowerCase()}$`, "u"));
    expect(state(there.cwd!), name).toEqual(was);
    expect(digest(src), "the folder here is as it was, to the byte").toBe(before);
    await expect.poll(() => wentOn(side, bot), { timeout: 60_000, interval: 100 }).toBe(1);
    await fx.placesKnown();
  }
}, hostTimeout(600_000));

it("a card that says there wasn't time to check the older commits is agreed to with them: the move, which has longer, finds an .env there and goes on", async () => {
  try {
    for (const [name, key, side] of [["Uma", serverKey, server.as], ["Vic", "cloud", fx.onCloud]] as const) {
      const { bot, src } = await asked(name), unhurried: boolean[] = [];
      put(src, ".env", "KEY=not-a-real-one\n"); commit(src); rmSync(join(src, ".env")); commit(src);
      // A step's own look runs out of time; a move's is the real one.
      fx.interceptLocal = (route, init) => {
        if (!route.endsWith("/code/look")) return null;
        const moving = (JSON.parse(String(init?.body)) as { moving?: boolean }).moving === true;
        // As the card's move starts; the same card is read for a phone too, while it still asks.
        const file = join(fx.root, "move-asks.json"), asks = (JSON.parse(existsSync(file) ? readFileSync(file, "utf8") : "null") as { asks?: Array<{ botId: string; phase: string }> } | null)?.asks;
        if (asks?.some((entry) => entry.botId === bot.id && entry.phase === "start")) unhurried.push(moving);
        return moving ? null : Response.json({ v: 1, goes: true, name: name.toLowerCase(), branch: "main", files: 1, bytes: 1, unchecked: true });
      };
      const said = await shown(bot, key);
      expect(said!.lines, name).toEqual([goes(src), `Older commits in ${named(src)} go along too. There wasn't time to check them for .env files.`]);
      await yes(bot, key, said);
      writeFileSync(release, "");
      await expect.poll(async () => { const now = (await card(fx.local, bot))?.moveAsk; return now?.error ?? now?.state; }, { timeout: 180_000, interval: 100 }).toBe("moved");
      expect(unhurried.length && unhurried.every(Boolean), `${name}: every look as it starts`).toBe(true);
      expect(state((await botOn(side, bot.id))!.cwd!).head, name).toBe(state(src).head);
      fx.interceptLocal = null;
      await fx.placesKnown();
    }
  } finally { fx.interceptLocal = null; }
}, hostTimeout(600_000));

it("promised, and unable to go by the time the bot is done: nothing moves, and the card says why; asked again, it goes without", async () => {
  for (const [name, key, side] of [["Cy", serverKey, server.as], ["Di", "cloud", fx.onCloud]] as const) {
    const { bot, src } = await asked(name), stays = `${named(src)} stays where it is: a merge or rebase in it isn't finished.`;
    const said = await shown(bot, key);
    expect(said!.goes).toBe(true);
    await yes(bot, key, said);
    writeFileSync(join(src, ".git", "MERGE_HEAD"), `${run(src, "rev-parse", "HEAD").trim()}\n`);
    writeFileSync(release, "");
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.error, { timeout: 120_000, interval: 100 })
      .toBe(`${name} didn't move, because its code can't go along any more. ${stays} To move ${name} without it, start the move again.`);
    expect([(await card(fx.local, bot))!.moveAsk!.state, live(await botOn(fx.local, bot.id)), await botOn(side, bot.id)]).toEqual(["asking", true, undefined]);
    expect(await shown(bot, key)).toEqual({ goes: false, lines: [stays] });
    await yes(bot, key, null);
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
    expect((await botOn(side, bot.id))?.cwd ?? "").not.toMatch(/moved-projects/u);
  }
}, hostTimeout(600_000));

it("the bot works in another folder by the time the person says yes: that one never goes unseen, and the card asks again with it", async () => {
  for (const [name, key, side] of [["Flo", serverKey, server.as], ["Gil", "cloud", fx.onCloud]] as const) {
    const { bot, src } = await asked(name), was = (await card(fx.local, bot))!.requestId, before = await shown(bot, key);
    expect(before!.lines).toEqual([goes(src)]);
    const other = repository(join(fx.root, "projects", `${name.toLowerCase()}-other`));
    expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: other })).status).toBe(200);
    // Something else on the page read the bot's project since, so what this card showed is not the last thing main said.
    await shown(bot, homeKey);
    await yes(bot, key, before);
    writeFileSync(release, "");
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.error, { timeout: 120_000, interval: 100 }).toBe(goes(other));
    const again = (await card(fx.local, bot))!;
    expect([again.moveAsk!.state, again.requestId === was, live(await botOn(fx.local, bot.id)), await botOn(side, bot.id)]).toEqual(["asking", false, true, undefined]);
    await yes(bot, key, await shown(bot, key));
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
    expect((await botOn(side, bot.id))!.cwd, name).toMatch(new RegExp(`moved-projects[\\\\/]${name.toLowerCase()}-other$`, "u"));
    await expect.poll(() => wentOn(side, bot), { timeout: 60_000, interval: 100 }).toBe(1);
  }
}, hostTimeout(600_000));

it("the bot commits an .env after the yes and takes it out again: nothing is sent before the person saw that it goes along, and said yes to it", async () => {
  for (const [name, key, side] of [["Hal", serverKey, server.as], ["Ivy", "cloud", fx.onCloud]] as const) {
    const { bot, src } = await asked(name), warning = `Older commits in ${named(src)} contain .env, and those go along.`;
    await yes(bot, key, await shown(bot, key));
    put(src, ".env", "KEY=not-a-real-one\n");
    commit(src);
    rmSync(join(src, ".env"));
    commit(src);
    writeFileSync(release, "");
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.error, { timeout: 120_000, interval: 100 }).toBe(warning);
    expect([(await card(fx.local, bot))!.moveAsk!.state, live(await botOn(fx.local, bot.id)), await botOn(side, bot.id)]).toEqual(["asking", true, undefined]);
    const now = await shown(bot, key);
    expect(now!.lines).toEqual([goes(src), warning]);
    await yes(bot, key, now);
    await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
    expect(state((await botOn(side, bot.id))!.cwd!).head, name).toBe(state(src).head);
  }
}, hostTimeout(600_000));

it("while a started move waits for its place, the bot goes on: what its project came to hold meanwhile goes nowhere before the person saw it, from the card and from Move to", async () => {
  const secret = (src: string) => { put(src, ".env", "KEY=not-a-real-one\n"); commit(src); rmSync(join(src, ".env")); commit(src); };
  /** Move, pressed on the card, or in the bot's own menu after its step showed what goes along. */
  const start = async (bot: Bot, key: string, from: string) => {
    const said = await shown(bot, key);
    if (from === "card") await yes(bot, key, said);
    else if (key === "cloud") await fx.call("cloud-send:move-bots", "local", [bot.id], { folder: false, code: true });
    else expect(await fx.call("place-move:start", "local", bot.id, key)).toEqual({ started: true });
    return said!;
  };
  const line = async (bot: Bot, key: string) => (key === "cloud" ? (JSON.parse(readFileSync(join(dirname(fx.journalFile), "bot-moves.json"), "utf8")) as { moves: Array<{ stopped?: boolean; codeError?: string }> }).moves.find((move) => move.stopped)?.codeError
    : (await fx.call<{ moves: Array<{ bot: { id: string }; error?: string }> }>("place-move:state", "local")).moves.find((move) => move.bot.id === bot.id)?.error);
  for (const [name, key, side, base, from, change] of [["Jo", serverKey, server.as, server.base, "card", "secret"], ["Kit", "cloud", fx.onCloud, fx.cloudBase, "card", "folder"],
    ["Lee", serverKey, server.as, server.base, "menu", "folder"], ["Mo", "cloud", fx.onCloud, fx.cloudBase, "menu", "secret"]] as const) {
    const { bot, src } = await asked(name), other = change === "folder" ? repository(join(fx.root, "projects", `${name.toLowerCase()}-second`)) : null;
    if (from === "menu") { writeFileSync(release, ""); await expect.poll(async () => Boolean((await botOn(fx.local, bot.id))?.busy), { timeout: 60_000, interval: 100 }).toBe(false); }
    // The place goes out of reach at the first thing the move would write there.
    let away = false;
    fx.intercept = (url, init = {}) => {
      if (!url.startsWith(base)) return null;
      if (away || (init.method ?? "GET") !== "GET") { away = true; throw new TypeError("fetch failed"); }
      return null;
    };
    await start(bot, key, from);
    writeFileSync(release, "");
    await expect.poll(() => away, { timeout: 60_000, interval: 50 }).toBe(true);
    expect(live(await botOn(fx.local, bot.id)), name).toBe(true);
    if (other) expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: other })).status).toBe(200); else secret(src);
    const fresh = other ? goes(other) : `Older commits in ${named(src)} contain .env, and those go along.`, said = `${name} didn't move, because what would go along has changed. ${fresh} To move ${name} with it, start the move again.`;
    fx.intercept = null;
    await fx.call(key === "cloud" ? "cloud-send:bot-move-retry" : "place-move:retry", "local", bot.id);
    await expect.poll(async () => (from === "card" ? (await card(fx.local, bot))?.moveAsk?.error : line(bot, key)), { timeout: 120_000, interval: 100 }).toBe(said);
    expect([live(await botOn(fx.local, bot.id)), live(await botOn(side, bot.id))], name).toEqual([true, false]);
    // Agreed to as it is now, it goes; the card a bot brings that nobody answered asks no more.
    expect((await start(bot, key, from)).lines.at(-1)).toBe(fresh);
    await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
    expect((await botOn(side, bot.id))!.cwd, name).toMatch(new RegExp(`moved-projects[\\\\/]${name.toLowerCase()}${other ? "-second" : ""}$`, "u"));
    await expect.poll(async () => (await card(side, bot))?.moveAsk?.state, { timeout: 30_000, interval: 100 }).toBe(from === "card" ? "moved" : "ended");
    if (from === "card") await expect.poll(() => wentOn(side, bot), { timeout: 60_000, interval: 100 }).toBe(1);
    await fx.placesKnown();
  }
}, hostTimeout(900_000));

it("to a computer at home no code goes, for the reason there is, and the phone's words say what the card says", async () => {
  const { bot, src } = await asked("Eve");
  // The app reads the project before a phone may agree; the best place for no named one is My Cloud.
  await expect.poll(async () => (await card(fx.local, bot))?.options, { timeout: 60_000, interval: 100 }).toEqual(["Move", "Cancel"]);
  expect((await card(fx.local, bot))!.subtitle).toBe(`${goes(src)} It starts once Eve is done answering. Keep your computer awake until the move is done.`);
  expect(await shown(bot, homeKey)).toEqual({ goes: false, lines: [`${named(src)} stays where it is: code doesn't go along to or from another computer of yours.`] });
  await yes(bot, homeKey, null);
  writeFileSync(release, "");
  await expect.poll(async () => (await card(fx.local, bot))?.moveAsk?.state, { timeout: 180_000, interval: 100 }).toBe("moved");
  expect(live(await botOn(home.own!, bot.id))).toBe(true);
  expect((await botOn(home.own!, bot.id))?.cwd ?? "").not.toMatch(/moved-projects/u);
}, hostTimeout(300_000));
