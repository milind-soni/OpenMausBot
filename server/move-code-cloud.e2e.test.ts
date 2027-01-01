// The Git project a bot works in going along to My Cloud and back, end to end: this computer's server and a Cloud home with
// main's own wiring between them, as the page's channels start it (scripts/testing/cloud-send-fixture.ts). The move with a
// server of the person's own, and its crashes, are in server/place-move-code.e2e.test.ts. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { shownFolder } from "../electron/move-lending.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { commit, digest, PLAIN_GIT, put, repository, run, state } from "./move-code/testing.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; name: string; threadId: string; cwd?: string; hidden?: boolean; movedTo?: { state: string } };
let fx: CloudSendFixture;
/** What the last turn on My Cloud was started with. */
const dump = join(mkdtempSync(join(tmpdir(), "omb-code-turn-")), "turn.json");
beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-code-${randomBytes(8).toString("hex")}`, env: { ...PLAIN_GIT, OMB_ENVIRONMENT_LABEL: "MacBook Air" },
    cloudEngine: `process.env.FAKE_CLAUDE_DUMP = ${JSON.stringify(dump)};` });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, botMoves: true } };
}, hostTimeout(90_000));
afterAll(async () => { await fx?.close(); rmSync(dirname(dump), { recursive: true, force: true }); });

const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const named = (folder: string) => shownFolder(folder, homedir());
const under = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
const moves = () => { const file = join(dirname(fx.journalFile), "bot-moves.json"); return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { moves: Array<{ phase: string; stopped?: boolean; bots: Bot[] }> }).moves : []; };
const facts = (bots: Bot[]) => fx.call<{ goes: number; lines: string[] }>("cloud-send:move-code", "local", bots.map((bot) => bot.id));
const go = (bots: Bot[], code = true) => fx.call("cloud-send:move-bots", "local", bots.map((bot) => bot.id), { folder: false, ...(code ? { code } : {}) });
const over = () => expect.poll(() => moves().length > 0 && moves().every((move) => move.phase === "done"), { timeout: 120_000, interval: 250, message: JSON.stringify(moves()) }).toBe(true);
const stopped = () => expect.poll(() => moves().some((move) => move.stopped), { timeout: 60_000, interval: 100 }).toBe(true);
async function home(bot: Bot) {
  await fx.call("place-move:start", "local", bot.id, "computer");
  const view = () => fx.placeMove.views().find((entry) => entry.bot.id === bot.id);
  await expect.poll(() => view()?.state, { timeout: 120_000, interval: 100 }).toSatisfy((said: string) => ["done", "refused", "failed"].includes(said));
  return view();
}
async function working(name: string) {
  const src = repository(join(fx.root, "projects", name.toLowerCase()));
  put(src, "a.txt", "edited\n"); put(src, "new.txt", "new\n");
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src, soul: `You are ${name}.` })).status).toBe(200);
  return { bot, src };
}

it("the code of each bot that has some goes with the choice, and comes back with one of them", async () => {
  const ada = await working("Ada"), bo = await working("Bo");
  const was = [state(ada.src), state(bo.src)], before = [digest(ada.src), digest(bo.src)];
  expect(await facts([ada.bot, bo.bot])).toMatchObject({ goes: 2, lines: [`The code in ${named(ada.src)}, ${named(bo.src)} goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.`] });
  // What is read of another bot meanwhile takes nothing from what this step said.
  const other = (await fx.local("POST", "/api/bots", { name: "Di", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect(await facts([other])).toEqual({ goes: 0, lines: [] });
  // Nor does Move, pressed while a larger choice is read and the last answer is still on the screen.
  const wider = facts([ada.bot, bo.bot, other]);
  await go([ada.bot, bo.bot]);
  await wider;
  await over();
  expect([digest(ada.src), digest(bo.src)], "the folders here are as they were, to the byte").toEqual(before);
  for (const [at, { bot }] of [ada, bo].entries()) {
    const there = (await botOn(fx.onCloud, bot.id))!;
    expect(there.cwd).toMatch(new RegExp(`${bot.id}[\\\\/]moved-projects[\\\\/]${bot.name.toLowerCase()}$`, "u"));
    expect(state(there.cwd!)).toEqual(was[at]);
    await expect.poll(() => under(join(dirname(there.cwd!), ".arriving")), { timeout: 30_000, interval: 50 }).toEqual([]);
  }
  await expect.poll(() => under(join(fx.desktopDataDir, "tmp", "move-code")), { timeout: 30_000, interval: 50 }).toEqual([]);

  // Ada goes on there, in the checkout that came with it.
  const cwd = (await botOn(fx.onCloud, ada.bot.id))!.cwd!;
  expect((await fx.onCloud("POST", `/api/bots/${ada.bot.id}/messages`, { text: "Go on.", threadId: ada.bot.threadId })).status).toBe(202);
  await expect.poll(() => (existsSync(dump) ? realpathSync((JSON.parse(readFileSync(dump, "utf8")) as { cwd: string }).cwd) : null), { timeout: 60_000, interval: 100 }).toBe(realpathSync(cwd));

  // Bo comes back with a commit; the folder here had edits of its own, so the code comes in a checkout of its own.
  const there = (await botOn(fx.onCloud, bo.bot.id))!.cwd!;
  commit(there, "from My Cloud");
  const kept = state(bo.src);
  const back = await fx.call<{ code: { goes: boolean; lines: string[] } }>("place-move:facts", "local", bo.bot.id, "computer");
  expect(back.code).toMatchObject({ goes: true, lines: ["The code in bo goes along, with its uncommitted edits. Files Git ignores and .env files stay behind."] });
  const view = await home(bo.bot);
  const mine = join(fx.desktopDataDir, "workspaces", bo.bot.id, "moved-projects", "bo");
  expect(view).toMatchObject({ state: "done", project: { how: "own", folder: named(mine), left: named(bo.src) } });
  expect(await botOn(fx.local, bo.bot.id)).toMatchObject({ cwd: mine });
  expect(run(mine, "log", "-1", "--format=%s").trim()).toBe("from My Cloud");
  expect(state(bo.src)).toEqual(kept);
}, hostTimeout(300_000));

it("code that can't go stays, and one that can't any more stops the choice with nothing changed", async () => {
  const { bot, src } = await working("Cy");
  expect((await facts([bot])).goes).toBe(1);
  writeFileSync(join(src, ".git", "MERGE_HEAD"), `${run(src, "rev-parse", "HEAD").trim()}\n`);
  await go([bot]);
  await stopped();
  expect(await botOn(fx.onCloud, bot.id)).toBeUndefined();
  expect((await botOn(fx.local, bot.id))?.movedTo).toBeUndefined();
  expect(await facts([bot])).toEqual({ goes: 0, lines: [`${named(src)} stays where it is: a merge or rebase in it isn't finished.`] });
  await go([bot], false);
  await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, { timeout: 120_000, interval: 100 }).toBe("moved");
  expect((await botOn(fx.onCloud, bot.id))?.cwd ?? "").not.toMatch(/moved-projects/u);
}, hostTimeout(300_000));

it("code that My Cloud has gone on with is turned away after the yes, and the bot goes the next time without it: one bot, a choice of several, and never for another project", async () => {
  const [fay, gus, ivo] = [await working("Fay"), await working("Gus"), await working("Ivo")];
  await facts([fay.bot, gus.bot, ivo.bot]);
  await go([fay.bot, gus.bot, ivo.bot]);
  await over();
  const tips: Record<string, string> = {};
  for (const { bot, src } of [fay, gus, ivo]) {
    tips[bot.id] = commit((await botOn(fx.onCloud, bot.id))!.cwd!, "from My Cloud");
    expect(await home(bot)).toMatchObject({ state: "done" });
    // The person goes back to the folder of before, which has not got that commit.
    expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src })).status).toBe(200);
  }
  const line = (src: string) => `${named(src)} stays where it is: My Cloud has commits on main that it doesn't.`;
  const checkouts = (bot: Bot) => under(join(fx.root, "cloud", ".openmausbot", "workspaces", bot.id, "moved-projects")).filter((name) => !name.startsWith("."));
  const theirs = (bot: Bot, name: string) => run(join(fx.root, "cloud", ".openmausbot", "workspaces", bot.id, "moved-projects", name), "rev-parse", "HEAD").trim();

  // The step can't know of it, so the move is what finds out.
  expect((await facts([fay.bot])).goes).toBe(1);
  const before = digest(fay.src);
  await go([fay.bot]);
  await stopped();
  expect((await botOn(fx.local, fay.bot.id))?.movedTo).toBeUndefined();
  expect(await fx.call("cloud-send:bot-move-state", "local")).toMatchObject({ moving: [] });
  expect(await facts([fay.bot])).toEqual({ goes: 0, lines: [line(fay.src)] });
  await go([fay.bot], false);
  await expect.poll(async () => (await botOn(fx.local, fay.bot.id))?.movedTo?.state, { timeout: 120_000, interval: 100 }).toBe("moved");
  await over();
  expect([digest(fay.src), checkouts(fay.bot), theirs(fay.bot, "fay")]).toEqual([before, ["fay"], tips[fay.bot.id]]);

  // One in a choice does not hold the others back for good, nor does the code of another project on a branch of that name.
  const hal = await working("Hal"), other = repository(join(fx.root, "projects", "other"));
  run(other, "commit", "-q", "--amend", "-m", "another beginning");
  expect((await fx.local("PATCH", `/api/bots/${ivo.bot.id}`, { cwd: other })).status).toBe(200);
  const choice = [gus.bot, hal.bot, ivo.bot];
  expect((await facts(choice)).goes).toBe(3);
  await go(choice);
  await stopped();
  const goes = `The code in ${named(hal.src)}, ${named(other)} goes along, with its uncommitted edits. Files Git ignores and .env files stay behind.`;
  const said = await facts(choice);
  expect(said.goes).toBe(2);
  expect(said.lines).toHaveLength(2);
  expect(said.lines).toEqual(expect.arrayContaining([goes, line(gus.src)]));
  await go(choice);
  await over();
  for (const { id } of choice) expect((await botOn(fx.local, id))?.movedTo?.state).toBe("moved");
  expect([checkouts(gus.bot), theirs(gus.bot, "gus")]).toEqual([["gus"], tips[gus.bot.id]]);
  expect(checkouts(hal.bot)).toEqual(["hal"]);
  expect(checkouts(ivo.bot).sort()).toEqual(["ivo", "other"]);
  expect((await botOn(fx.onCloud, ivo.bot.id))?.cwd).toMatch(/other$/u);
}, hostTimeout(400_000));

it("Move everything after a bot came back with its code: it is live on My Cloud alone, and no checkout is touched on either side", async () => {
  const { bot, src } = await working("Jo");
  await facts([bot]);
  await go([bot]);
  await over();
  const theirs = (await botOn(fx.onCloud, bot.id))!.cwd!;
  commit(theirs, "from My Cloud");
  // Its code comes home too, as the step the person confirms says: a checkout of its own here, as the folder has edits.
  expect((await fx.call<{ code: { goes: boolean } }>("place-move:facts", "local", bot.id, "computer")).code.goes).toBe(true);
  expect(await home(bot)).toMatchObject({ state: "done", project: { how: "own", left: named(src) } });
  const mine = (await botOn(fx.local, bot.id))!.cwd!;
  expect([mine === src, run(mine, "log", "-1", "--format=%s").trim()]).toEqual([false, "from My Cloud"]);
  put(mine, "here.txt", "here since\n");
  commit(mine, "here since");
  const before = [digest(src), digest(mine), state(theirs)];
  await expect(async () => fx.call("cloud-send:move-everything", "local")).rejects.toThrow(/no My Cloud/);
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, botMoves: true, moves: true } };
  await fx.call("cloud-send:move-everything", "local");
  const phase = () => (existsSync(fx.journalFile) ? (JSON.parse(readFileSync(fx.journalFile, "utf8")) as { phase?: string } | null)?.phase : "");
  await expect.poll(async () => { await fx.oneHome.kick(); return phase(); }, { timeout: 200_000, interval: 500 }).toBe("done");
  const there = (await botOn(fx.onCloud, bot.id))!;
  expect([there.hidden === true, there.movedTo, there.cwd]).toEqual([false, undefined, theirs]);
  expect((await fx.local("GET", "/api/move/freeze")).body.frozen).toBe(true);
  expect([digest(src), digest(mine), state(theirs)]).toEqual(before);
  expect((fx.oneHome.view() as { left?: unknown }).left, "the done line names each project that came back and stays here, never where it lies")
    .toEqual(["Jo", "Bo"].map((label) => ({ label, error: `Its working folder ${label.toLowerCase()} stays on this computer.` })));
  expect((await fx.check()).gaps).toMatchObject({ items: [], parts: [], files: [] });
}, hostTimeout(400_000));
