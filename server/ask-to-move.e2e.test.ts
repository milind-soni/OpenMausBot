// A person asks a bot in its chat to move, end to end: the bot's turn calls the tool, the card's yes goes through main's
// own wiring (electron/one-home-main.mjs) to the real moves, and the bot goes on where it arrived. This computer's server,
// My Cloud and a computer at home (scripts/testing/cloud-send-fixture.ts); this app is killed at each step and the home
// computer switched off. Disposable homes; no network.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type AddedServer, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { MoveAskCard } from "../shared/move-ask.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Row = { id: string; role: string; kind?: string; text?: string; tool?: { name: string; ok?: boolean; output?: string }; threadRef?: { threadId: string }; card?: { requestId?: string; options: string[]; dismissed?: boolean; moveAsk?: MoveAskCard } };
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string; back?: boolean } };

const ON = "Carrying on over here.";
let fx: CloudSendFixture, home: AddedServer, homeKey = "", release = "";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sides = (): Array<[string, Side]> => [["laptop", fx.local], ["home", home.own!], ["cloud", fx.onCloud]];
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const rows = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const cards = async (side: Side, bot: Bot) => (await rows(side, bot)).filter((row) => row.card?.moveAsk);
const ask = async (side: Side, bot: Bot) => (await cards(side, bot)).at(-1)?.card?.moveAsk;
/** The times the bot went on by itself, counted where it lives. */
const wentOn = async (side: Side, bot: Bot) => (await rows(side, bot)).filter((row) => row.role === "bot" && row.kind === "text" && row.text?.includes(ON)).length;
const idle = async (side: Side, bot: Bot) => { const now = await botOn(side, bot.id); return Boolean(now && now.activity !== "working" && !now.busy); };
async function where(botId: string) {
  const found = await Promise.all(sides().map(async ([name, side]) => { const bot = await botOn(side, botId).catch(() => undefined); return bot && !bot.movedTo && !bot.hidden ? name : ""; }));
  return found.filter(Boolean).join("+") || "none";
}
/** Where the bot is live, sampled the whole time `work` runs: never in two places. The first move from this computer to My
 * Cloud sends a copy ahead while the bot still works here: that copy must not go on before the one here is held. */
async function oneLive<T>(bot: Bot, work: () => Promise<T>, first = false): Promise<T> {
  const seen = new Set<string>(), before = await wentOn(fx.local, bot);
  let on = true;
  const look = async () => {
    if (first && await wentOn(fx.onCloud, bot) > before && !(await botOn(fx.local, bot.id))?.movedTo) return "went on before the switch: laptop+cloud";
    const at = await where(bot.id);
    return first && at === "laptop+cloud" ? "laptop, a copy ahead" : at;
  };
  const loop = (async () => { while (on) { seen.add(await look().catch(() => "")); await sleep(25); } })();
  try { return await work(); } finally { on = false; await loop; expect([...seen].filter((at) => at.includes("+")), "never live in two places").toEqual([]); }
}
async function write(side: Side, bot: Bot, text: string) {
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
}
async function made(name: string) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await write(fx.local, bot, `Hello ${name}.`);
  await expect.poll(async () => await idle(fx.local, bot) && (await rows(fx.local, bot)).length >= 2, { timeout: 60_000, interval: 100 }).toBe(true);
  return bot;
}
/** The person asks in the chat, and the bot's card comes up. */
async function asked(side: Side, bot: Bot, text: string) {
  const before = (await cards(side, bot)).length;
  await write(side, bot, text);
  await expect.poll(async () => (await cards(side, bot)).length, { timeout: 60_000, interval: 50, message: "a card" }).toBe(before + 1);
  return (await cards(side, bot)).at(-1)!;
}
const yes = (card: Row, bot: Bot, key: string) => fx.call("place-move:ask", "local", { id: card.card!.requestId!, botId: bot.id, bot: bot.name }, key);
const journal = () => { const file = join(fx.root, "move-asks.json"); return existsSync(file) ? ((JSON.parse(readFileSync(file, "utf8")) as { asks?: Array<{ botId: string; phase: string }> } | null)?.asks ?? []) : []; };
/** The move is over, on the card where it was asked and on the one where it lives, and it went on there `times`. */
async function over(bot: Bot, from: Side, to: Side, times: number) {
  await expect.poll(async () => (await ask(from, bot))?.state, { timeout: 180_000, interval: 100, message: JSON.stringify(journal()) }).toBe("moved");
  await expect.poll(() => journal().filter((entry) => entry.botId === bot.id).length, { timeout: 60_000, interval: 100 }).toBe(0);
  expect((await ask(to, bot))?.state).toBe("moved");
  await expect.poll(async () => await idle(to, bot) && await wentOn(to, bot), { timeout: 60_000, interval: 100 }).toBe(times);
}

beforeAll(async () => {
  release = join(process.env.TMPDIR ?? "/tmp", `omb-ask-to-move-${process.pid}`);
  const scripts = `${release}-calls.json`, replies = `${release}-replies.json`;
  const move = (to: string | null, note: string) => ({ name: "ask_to_move", server: "agents", input: { ...(to ? { to } : {}), note } });
  writeFileSync(scripts, JSON.stringify({
    "you now run on": [],
    "PLANE": [move(null, "Finish chapter four.")], "TO-CLOUD": [move("my cloud", "Finish chapter four.")], "TO-HOME": [move("the Mac mini", "Finish chapter four.")], "COME-BACK": [move("this computer", "Finish chapter five.")],
    "HAND-ON": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: ["Worker"], message: "TO-CLOUD: move to my cloud.", reply: "none" } }],
    "SLOWLY": [move("my cloud", "Finish chapter four."), { name: "Bash", input: { command: "sleep" }, hold: true, release }],
  }));
  writeFileSync(replies, JSON.stringify({ "you now run on": ON }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(scripts)}; process.env.FAKE_CLAUDE_MARKER_REPLIES = ${JSON.stringify(replies)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-ask-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  // Its bots stay on this computer: only the ones asked for move.
  await fx.call("one-home:keep-set", "local", true);
  home = await fx.addServer("Mac mini", { computer: true, engine });
  homeKey = ownPlaceKey(((await (await fetch(`${home.base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string }).environmentId);
  await fx.placesKnown();
}, hostTimeout(240_000));
afterAll(async () => { await fx?.close(); for (const file of ["", "-calls.json", "-replies.json"]) rmSync(`${release}${file}`, { force: true }); });
afterEach((context) => { fx.beforeAsksJournalWrite = null; fx.intercept = null; fx.interceptLocal = null; if (context.task.result?.state === "fail") console.log(JSON.stringify(journal()), fx.logs().slice(-5000)); });

it("asked in chat, on full access: a card, nothing moved; the owner's yes moves it to My Cloud and it goes on there once, then comes back the same way", async () => {
  const bot = await made("Rover");
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" })).status).toBeLessThan(300);
  const card = await asked(fx.local, bot, "PLANE: I'm getting on a plane, keep going without my laptop.");
  await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
  expect(await ask(fx.local, bot)).toMatchObject({ state: "asking", note: "Finish chapter four." });
  await expect.poll(async () => (await ask(fx.local, bot))?.place, { timeout: 30_000, message: "a phone learns where it would go" }).toEqual({ key: "cloud", kind: "my-cloud", name: "My Cloud" });
  expect(await where(bot.id)).toBe("laptop");
  // A yes that is not a click in the app or on the paired phone moves nothing, whoever sends it.
  const refused = await fx.local("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card!.requestId, behavior: "allow" });
  expect(refused.status, JSON.stringify(refused.body)).toBe(403);
  expect((await ask(fx.local, bot))?.state).toBe("asking");

  await oneLive(bot, async () => { await yes(card, bot, "cloud"); await over(bot, fx.local, fx.onCloud, 1); }, true);
  expect(await where(bot.id)).toBe("cloud");
  expect(await ask(fx.local, bot)).toMatchObject({ place: { key: "cloud" }, wentOn: true });
  expect(failedTurns(await rows(fx.onCloud, bot) as never)).toEqual([]);
  expect((await rows(fx.onCloud, bot)).some((row) => row.role === "user" && row.text?.includes("you now run on")), "what it was told is not the person's line").toBe(false);

  const back = await asked(fx.onCloud, bot, "COME-BACK: come back to this computer.");
  await oneLive(bot, async () => { await yes(back, bot, "computer"); await over(bot, fx.onCloud, fx.local, 2); });
  expect(await where(bot.id)).toBe("laptop");
}, hostTimeout(400_000));

it("to the computer at home, on to My Cloud from there, and back: one live bot, and each time it goes on once", async () => {
  const bot = await made("Homer");
  const there = await asked(fx.local, bot, "TO-HOME: move to the Mac mini.");
  await expect.poll(async () => (await ask(fx.local, bot))?.place, { timeout: 30_000 }).toEqual({ key: homeKey, kind: "home-computer", name: "Mac mini" });
  await oneLive(bot, async () => { await yes(there, bot, homeKey); await over(bot, fx.local, home.own!, 1); });
  expect(await where(bot.id)).toBe("home");
  const onward = await asked(home.own!, bot, "TO-CLOUD: now to my cloud.");
  await oneLive(bot, async () => { await yes(onward, bot, "cloud"); await over(bot, home.own!, fx.onCloud, 2); });
  expect(await where(bot.id)).toBe("cloud");
  const back = await asked(fx.onCloud, bot, "COME-BACK please.");
  await oneLive(bot, async () => { await yes(back, bot, "computer"); await over(bot, fx.onCloud, fx.local, 3); });
  expect(await where(bot.id)).toBe("laptop");
}, hostTimeout(600_000));

it("this app and its server are killed at every step: the move ends the same, with one live bot that went on once", async () => {
  const bot = await made("Phoenix");
  let times = 0;
  // Killed as it is about to write each step down, to My Cloud and back by turns.
  for (const phase of ["wait", "start", "move", "arrive", "tell"]) {
    const out = times % 2 === 0, from = out ? fx.local : fx.onCloud, to = out ? fx.onCloud : fx.local;
    const card = await asked(from, bot, out ? "TO-CLOUD now." : "COME-BACK now.");
    let dead = false;
    fx.beforeAsksJournalWrite = (value) => { if (dead || (value?.asks ?? []).some((entry: { botId: string; phase: string }) => entry.botId === bot.id && entry.phase === phase)) { dead = true; throw new Error("killed"); } };
    await oneLive(bot, async () => {
      await yes(card, bot, out ? "cloud" : "computer").catch(() => {});
      await expect.poll(() => dead, { timeout: 180_000, interval: 25, message: `killed at ${phase}` }).toBe(true);
      await fx.relaunch();
      fx.beforeAsksJournalWrite = null;
      await fx.oneHome.kick();
      times += 1;
      await over(bot, from, to, times);
    }, times === 0);
    expect(await where(bot.id), `killed at ${phase}`).toBe(out ? "cloud" : "laptop");
  }
}, hostTimeout(900_000));

it("the app starts again before it knows the account: a yes to My Cloud waits, from this computer and from the one at home, and goes on once it is known", async () => {
  const bot = await made("Vera"), signedIn = fx.account.state;
  for (const [from, to, key, text] of [[fx.local, home.own!, homeKey, "TO-HOME now."], [home.own!, fx.onCloud, "cloud", "TO-CLOUD now."], [fx.onCloud, fx.local, "computer", "COME-BACK now."], [fx.local, fx.onCloud, "cloud", "TO-CLOUD now."]] as const) {
    const times = await wentOn(from, bot), card = await asked(from, bot, text);
    if (key !== "cloud") { await yes(card, bot, key); await over(bot, from, to, times + 1); continue; }
    let dead = false;
    // Killed before its move begins: the yes is written down, and nothing of the move is.
    fx.beforeAsksJournalWrite = (value) => { if (dead || (value?.asks ?? []).some((entry: { botId: string; phase: string }) => entry.botId === bot.id && entry.phase === "start")) { dead = true; throw new Error("killed"); } };
    await yes(card, bot, key).catch(() => {});
    await expect.poll(() => dead, { timeout: 60_000, interval: 25 }).toBe(true);
    fx.account.state = { status: "signed-out", message: "restoring" } as never;
    await fx.relaunch();
    fx.beforeAsksJournalWrite = null;
    await fx.placesKnown();
    await fx.oneHome.kick();
    await expect.poll(() => journal().find((entry) => entry.botId === bot.id)?.phase, { timeout: 60_000, interval: 50 }).toBe("start");
    await sleep(3_000);
    expect([(await ask(from, bot))?.state, (await ask(from, bot))?.error, journal().find((entry) => entry.botId === bot.id)?.phase]).toEqual(["moving", undefined, "start"]);
    fx.account.state = signedIn;
    await fx.oneHome.kick();
    await over(bot, from, to, times + 1);
  }
}, hostTimeout(600_000));

it("while the account isn't known yet the card waits and can be cancelled: a message, Cancel, or a move by hand ends it, also when the app was closed on a card that said it moves", async () => {
  const bot = await made("Nora"), signedIn = fx.account.state, unknown = { status: "signed-out", message: "restoring" } as never;
  const entry = () => journal().find((one) => one.botId === bot.id)?.phase;
  const no = {
    message: () => write(fx.local, bot, "No, stay here after all."),
    cancel: async (card: Row) => expect((await fx.local("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card!.requestId, behavior: "deny" })).status).toBe(200),
    // A card that says it moves has no Cancel: this is the app's own word to it.
    route: async (card: Row) => expect((await fx.local("POST", `/api/move-asks/${card.card!.requestId}`, { act: "cancel" })).status).toBe(200),
  };
  try {
    for (const [killed, says, end] of [[false, "message", "overtaken"], [false, "cancel", "cancelled"], [true, "message", "overtaken"], [true, "route", "cancelled"]] as const) {
      const card = await asked(fx.local, bot, "TO-CLOUD now."), label = `${killed ? "closed on a card that moves" : "waiting"}, ${says}`;
      await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
      if (killed) {
        let dead = false;
        fx.beforeAsksJournalWrite = (value) => { if (dead || (value?.asks ?? []).some((one: { botId: string; phase: string }) => one.botId === bot.id && one.phase === "start")) { dead = true; throw new Error("killed"); } };
        await yes(card, bot, "cloud").catch(() => {});
        await expect.poll(() => dead, { timeout: 60_000, interval: 25 }).toBe(true);
        fx.account.state = unknown;
        await fx.relaunch();
        fx.beforeAsksJournalWrite = null;
        await fx.placesKnown();
        await fx.oneHome.kick();
      } else {
        // The account is lost sight of once the yes is written down.
        fx.beforeAsksJournalWrite = (value) => { if ((value?.asks ?? []).some((one: { botId: string }) => one.botId === bot.id)) fx.account.state = unknown; };
        await yes(card, bot, "cloud");
      }
      await expect.poll(entry, { timeout: 60_000, interval: 50, message: label }).toBe(killed ? "start" : "wait");
      await sleep(2_500);
      expect([(await ask(fx.local, bot))?.state, entry()], label).toEqual(killed ? ["moving", "start"] : ["waiting", "wait"]);
      await no[says](card);
      fx.beforeAsksJournalWrite = null;
      fx.account.state = signedIn;
      await fx.oneHome.kick();
      await expect.poll(entry, { timeout: 60_000, interval: 50, message: label }).toBeUndefined();
      await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
      await sleep(1_500);
      expect([(await cards(fx.local, bot)).at(-1)!.card!.moveAsk!.state, await where(bot.id), (await botOn(fx.local, bot.id))?.movedTo], label).toEqual([end, "laptop", undefined]);
    }
    const card = await asked(fx.local, bot, "TO-CLOUD now.");
    await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
    fx.beforeAsksJournalWrite = (value) => { if ((value?.asks ?? []).some((one: { botId: string }) => one.botId === bot.id)) fx.account.state = unknown; };
    await yes(card, bot, "cloud");
    expect(entry()).toBe("wait");
    expect(await fx.call("place-move:start", "local", bot.id, homeKey)).toEqual({ started: true });
    await expect.poll(() => where(bot.id), { timeout: 180_000, interval: 100 }).toBe("home");
    fx.beforeAsksJournalWrite = null;
    fx.account.state = signedIn;
    await fx.oneHome.kick();
    await expect.poll(entry, { timeout: 60_000, interval: 50 }).toBeUndefined();
    await sleep(2_000);
    expect([await where(bot.id), (await ask(fx.local, bot))?.state]).toEqual(["home", "ended"]);
  } finally { fx.account.state = signedIn; }
}, hostTimeout(600_000));

it("My Cloud can't take it, so on the same card it goes to the computer at home instead: that move is the one the card follows", async () => {
  const bot = await made("Eve"), card = await asked(fx.local, bot, "PLANE: carry on over there.");
  fx.interceptLocal = (route) => (route.startsWith("/api/cloud-send?move=1") ? new Response(JSON.stringify({ v: 1, items: [] }), { status: 200, headers: { "Content-Type": "application/json" } }) : null);
  expect(await yes(card, bot, "cloud")).toEqual({ accepted: true });
  await expect.poll(async () => (await ask(fx.local, bot))?.error, { timeout: 60_000, interval: 100 }).toBe("These bots have nothing to move yet.");
  expect([(await ask(fx.local, bot))?.state, await where(bot.id)]).toEqual(["asking", "laptop"]);
  fx.interceptLocal = null;
  // It asks again as a new request on the same card: a yes to the first one starts nothing.
  await expect(yes(card, bot, homeKey)).rejects.toThrow("This card is no longer here.");
  expect(await fx.local("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card!.requestId, behavior: "allow" })).toMatchObject({ status: 403, body: { error: "This card is no longer open." } });
  expect((await ask(fx.local, bot))?.state).toBe("asking");
  expect(await yes((await cards(fx.local, bot)).at(-1)!, bot, homeKey)).toEqual({ accepted: true });
  await over(bot, fx.local, home.own!, 1);
  expect(await where(bot.id)).toBe("home");
  // Try again and the next look start nothing of what was refused.
  await fx.call("place-move:retry", "local");
  await fx.oneHome.kick();
  await sleep(2_000);
  expect(await where(bot.id)).toBe("home");
}, hostTimeout(300_000));

it("the home computer goes off once it has the bot: the card never says the bot moved until it answers, and it goes on once when it is back", async () => {
  const bot = await made("Islander");
  const card = await asked(fx.local, bot, "TO-HOME: move to the Mac mini.");
  let off: Promise<void> | null = null;
  fx.beforeAsksJournalWrite = (value) => { if (!off && (value?.asks ?? []).some((entry: { botId: string; phase: string }) => entry.botId === bot.id && entry.phase === "arrive")) off = home.stop(); };
  await yes(card, bot, homeKey);
  await expect.poll(() => off !== null, { timeout: 180_000, interval: 25 }).toBe(true);
  await off;
  await sleep(3_000);
  expect((await ask(fx.local, bot))?.state).toBe("moving");
  await home.start();
  await oneLive(bot, () => over(bot, fx.local, home.own!, 1));
  expect(await where(bot.id)).toBe("home");
}, hostTimeout(400_000));

it("a message from the person before it starts cancels it; so does Cancel", async () => {
  const bot = await made("Waverer");
  const card = await asked(fx.local, bot, "SLOWLY: move to my cloud.");
  await yes(card, bot, "cloud");
  expect(await ask(fx.local, bot), "it waits for the running reply").toMatchObject({ state: "waiting", place: { key: "cloud" } });
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text: "Wait, add the chart first.", threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => (await cards(fx.local, bot))[0]!.card!.moveAsk!.state, { timeout: 30_000, interval: 50 }).toBe("overtaken");
  writeFileSync(release, "");
  await expect.poll(() => journal().length, { timeout: 30_000, interval: 50 }).toBe(0);
  await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
  expect(await where(bot.id)).toBe("laptop");
  rmSync(release, { force: true });

  const second = await asked(fx.local, bot, "SLOWLY: all right, move to my cloud.");
  await yes(second, bot, "cloud");
  expect((await fx.local("POST", `/api/threads/${bot.threadId}/respond`, { requestId: second.card!.requestId, behavior: "deny" })).status).toBe(200);
  expect((await ask(fx.local, bot))?.state).toBe("cancelled");
  writeFileSync(release, "");
  await expect.poll(() => journal().length, { timeout: 30_000, interval: 50 }).toBe(0);
  await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
  expect(await where(bot.id)).toBe("laptop");
  expect(await wentOn(fx.local, bot)).toBe(0);
}, hostTimeout(300_000));

it("the person writes first where it arrived: it answers them, and doesn't go on by itself as well", async () => {
  const bot = await made("Early");
  const card = await asked(fx.local, bot, "TO-CLOUD now.");
  let dead = false;
  fx.beforeAsksJournalWrite = (value) => { if (dead || (value?.asks ?? []).some((entry: { botId: string; phase: string }) => entry.botId === bot.id && entry.phase === "arrive")) { dead = true; throw new Error("killed"); } };
  await yes(card, bot, "cloud");
  await expect.poll(() => dead, { timeout: 180_000, interval: 25 }).toBe(true);
  await write(fx.onCloud, bot, "I'm here already. What is left?");
  await expect.poll(() => idle(fx.onCloud, bot), { timeout: 60_000 }).toBe(true);
  await fx.relaunch();
  fx.beforeAsksJournalWrite = null;
  await fx.oneHome.kick();
  await over(bot, fx.local, fx.onCloud, 0);
  expect(await ask(fx.local, bot)).toMatchObject({ wentOn: false });
}, hostTimeout(400_000));

it("a routine, a webhook and another bot's hand-off never raise a card, whatever their text says", async () => {
  const bot = await made("Worker");
  const routine = (await fx.local("POST", "/api/routines", { name: "Daily", prompt: "TO-CLOUD: move to my cloud.", botId: bot.id, schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15 })).body;
  const id = (routine.routine ?? routine).id as string;
  expect((await fx.local("POST", `/api/routines/${id}/run`)).status).toBeLessThan(300);
  const hook = (await fx.local("POST", "/api/webhooks", { name: "Leads", prompt: "TO-CLOUD: move to my cloud.", botId: bot.id })).body;
  expect((await fetch(hook.credential.url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "one" }, body: JSON.stringify({ text: "TO-CLOUD" }) })).status).toBe(202);
  const runs = async () => ((await fx.local("GET", "/api/routines")).body.runs ?? []) as Array<{ botId?: string; threadId?: string; status: string }>;
  await expect.poll(async () => { const mine = (await runs()).filter((run) => run.botId === bot.id); return mine.length >= 2 && mine.every((run) => !["queued", "running"].includes(run.status)); }, { timeout: 120_000, interval: 200, message: JSON.stringify(await runs()) }).toBe(true);
  const lead = await made("Lead");
  await write(fx.local, lead, "HAND-ON: pass it to Worker.");
  // The engine tried to call the tool in each of the three; none of them was offered it.
  const answers = async () => {
    const own = (await runs()).filter((run) => run.botId === bot.id).map((run) => run.threadId!), given = (await rows(fx.local, bot)).flatMap((row) => row.threadRef ? [row.threadRef.threadId] : []);
    const all = await Promise.all([...own, ...given].map((threadId) => rows(fx.local, { ...bot, threadId })));
    return all.flat().flatMap((row) => row.tool?.name === "ask_to_move" && row.tool.ok === false ? [row.tool.output] : []);
  };
  await expect.poll(answers, { timeout: 60_000, interval: 200 }).toEqual(Array(3).fill("Unknown tool: ask_to_move"));
  expect((await fx.local("GET", "/api/move-asks")).body.asks.filter((entry: { botId: string }) => entry.botId === bot.id)).toEqual([]);
  expect(await where(bot.id)).toBe("laptop");
}, hostTimeout(300_000));
