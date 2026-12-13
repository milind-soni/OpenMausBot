// Copy my bots to My Cloud, against what My Cloud holds of its own, end to end: this computer's server and a Cloud home
// (scripts/testing/cloud-send-fixture.ts) with main's own wiring between them. My Cloud's own save of a login replaces
// any login of the same account, under whatever key it lists it; a bot's field My Cloud did not take on the bot's first
// arrival and was then changed there; a routine of two bots, one of them nobody wrote to; a conversation setting cleared
// there; a move of another account the Admin paused. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { fingerprint } from "./cloud-send-verify.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
let fx: CloudSendFixture;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-own-${hex(8)}` });
}, hostTimeout(90_000));
afterAll(async () => { await fx?.close(); });

type Side = CloudSendFixture["local"];
type Done = { phase: string; theirs: string[]; left: Array<{ label: string; error: string }> };
/** A copy asked the way the page asks it, waited for. */
async function copyNow(): Promise<Done> {
  await fx.call("cloud-copy:start", "local");
  await expect.poll(() => fx.copy.state().running, { timeout: 240_000, interval: 250 }).toBe(false);
  return fx.copy.view() as Done;
}
type Bot = { id: string; threadId: string; soul?: string; title?: string; hidden?: boolean; approvalMode?: string };
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
/** My Cloud's login of this key holds this password: by its fingerprint, so no secret is read back. */
async function holds(key: string, password: string) {
  const nonce = randomBytes(32).toString("base64url");
  const answer = await fx.onCloud("POST", "/api/cloud-send/verify-secrets", { nonce });
  expect(answer.status).toBe(200);
  return (answer.body.secrets as Record<string, string>)[key] === fingerprint(nonce, { password, totp: null });
}

it("a login of an account My Cloud keeps to one host is left as My Cloud's, named as such, on every copy", async () => {
  const { local, onCloud } = fx;
  const nova = (await local("POST", "/api/bots", { name: "Nova" })).body.bot as Bot;
  expect((await local("PATCH", `/api/bots/${nova.id}`, { soul: "You are Nova." })).status).toBe(200);
  // The same account on both sides: here for any host of its site, there kept to its exact host. The keys differ.
  expect((await local("POST", "/api/logins", { site: "app.example.test", username: "ops", password: "HERE-PW-1" })).status).toBe(201);
  expect((await onCloud("POST", "/api/logins", { site: "app.example.test", username: "ops", password: "CLOUD-PW-1", exactHost: true })).status).toBe(201);
  const there = "login:example.test|ops|app.example.test";
  expect(await holds(there, "CLOUD-PW-1")).toBe(true);

  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done" });
  expect(await holds(there, "CLOUD-PW-1"), "My Cloud's password is still its own").toBe(true);
  expect(done.theirs, "named as left because My Cloud has its own").toContain("app.example.test");
  expect(done.left.map((entry) => entry.label), "never as one that did not reach My Cloud").not.toContain("app.example.test");
  expect(((await onCloud("GET", "/api/logins")).body.logins as Array<{ username: string }>).filter((login) => login.username === "ops")).toHaveLength(1);

  // Changed on both sides: the next copy still leaves My Cloud's, and says so again.
  expect((await onCloud("POST", "/api/logins", { site: "app.example.test", username: "ops", password: "CLOUD-PW-2", exactHost: true })).status).toBe(201);
  expect((await local("POST", "/api/logins", { site: "app.example.test", username: "ops", password: "HERE-PW-2" })).status).toBe(201);
  const again = await copyNow();
  expect(again, fx.logs()).toMatchObject({ phase: "done" });
  expect(await holds(there, "CLOUD-PW-2")).toBe(true);
  expect(again.theirs).toContain("app.example.test");
}, hostTimeout(600_000));

it("a login with a username of 500 characters is seen like any other: My Cloud's own of its account stays and is named", async () => {
  const { local, onCloud } = fx;
  const user = `u${"x".repeat(499)}`;
  expect((await local("POST", "/api/logins", { site: "ex3.test", username: user, password: "H-C" })).status).toBe(201);
  expect((await onCloud("POST", "/api/logins", { site: "app.ex3.test", username: user, password: "C-C", exactHost: true })).status).toBe(201);
  const there = `login:ex3.test|${user}|app.ex3.test`;
  expect(await holds(there, "C-C")).toBe(true);
  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done" });
  expect(await holds(there, "C-C"), "My Cloud's password is still its own").toBe(true);
  expect(done.theirs, "named by this computer's login").toContain("ex3.test");
  expect(done.left.map((entry) => entry.label)).not.toContain("ex3.test");
}, hostTimeout(600_000));

/** A copy with the app killed the moment it asks My Cloud for `id` back: nothing after is done, and what the app kept is
 * what it had saved by then; then the app is opened again. */
async function killedAtReadBack(id: string) {
  const record = join(fx.root, "cloud-send.json");
  let saved: string | null = null;
  fx.intercept = (url) => {
    if (saved !== null) throw new TypeError("fetch failed");
    if (new URL(url).searchParams.get("item") !== `bot:${id}`) return null;
    saved = readFileSync(record, "utf8");
    throw new TypeError("fetch failed");
  };
  try { await copyNow(); } finally { fx.intercept = null; }
  expect(saved, "it was made and then asked for").not.toBeNull();
  writeFileSync(record, saved!);
  await fx.relaunch({ kill: false });
}

it("the app killed between making a bot on My Cloud and reading it back: the bot waits archived and asking first, and the next copy completes it, leaving what was changed there", async () => {
  const { local, onCloud } = fx;
  const cut = (await local("POST", "/api/bots", { name: "Cut" })).body.bot as Bot;
  expect((await local("PATCH", `/api/bots/${cut.id}`, { soul: "Cut, written here.", title: "Helper", approvalMode: "edits" })).status).toBe(200);
  await killedAtReadBack(cut.id);
  expect(await botOn(onCloud, cut.id), "made archived, asking before it acts, empty").toMatchObject({ hidden: true, approvalMode: "ask" });
  expect((await botOn(onCloud, cut.id))?.soul ?? "").toBe("");
  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(await botOn(onCloud, cut.id), "completed").toMatchObject({ soul: "Cut, written here.", title: "Helper", approvalMode: "edits" });
  expect((await botOn(onCloud, cut.id))?.hidden ?? false, "and shown").toBe(false);
  expect(done.theirs).not.toContain("Cut");

  const edited = (await local("POST", "/api/bots", { name: "Edited" })).body.bot as Bot;
  expect((await local("PATCH", `/api/bots/${edited.id}`, { soul: "Edited, written here.", title: "Helper" })).status).toBe(200);
  await killedAtReadBack(edited.id);
  expect((await onCloud("PATCH", `/api/bots/${edited.id}`, { title: "Set on My Cloud." })).status).toBe(200);
  const again = await copyNow();
  expect(again, fx.logs()).toMatchObject({ phase: "done" });
  expect(await botOn(onCloud, edited.id), "what nobody changed there arrives; what was changed there stays").toMatchObject({ soul: "Edited, written here.", title: "Set on My Cloud." });
  expect(again.theirs).toContain("Edited");
}, hostTimeout(600_000));

it("a bot's field My Cloud did not take on its first arrival goes on the next copy, unless it was changed there since: then it stays and is named", async () => {
  const { local, onCloud } = fx;
  const fresh = (await local("POST", "/api/bots", { name: "Fresh" })).body.bot as Bot;
  const plain = (await local("POST", "/api/bots", { name: "Plain" })).body.bot as Bot;
  for (const bot of [fresh, plain]) expect((await local("PATCH", `/api/bots/${bot.id}`, { soul: `${bot.id === fresh.id ? "Fresh" : "Plain"}, written here.`, title: "Helper" })).status).toBe(200);
  // My Cloud answers every write of these bots' souls 503 during the first copy.
  const ids = new Set([fresh.id, plain.id]);
  fx.intercept = (url, init) => {
    const id = /\/api\/bots\/([\w-]+)$/u.exec(new URL(url).pathname)?.[1];
    return init.method === "PATCH" && id && ids.has(id) && typeof init.body === "string" && "soul" in JSON.parse(init.body)
      ? new Response(JSON.stringify({ error: "busy" }), { status: 503, headers: { "content-type": "application/json" } }) : null;
  };
  let first: Done;
  try { first = await copyNow(); } finally { fx.intercept = null; }
  expect(first, fx.logs()).toMatchObject({ phase: "done" });
  expect(first.left.map((entry) => entry.label)).toEqual(expect.arrayContaining(["Fresh", "Plain"]));
  expect((await botOn(onCloud, fresh.id))?.soul ?? "").toBe("");
  expect((await botOn(onCloud, fresh.id))?.title).toBe("Helper");

  // The person writes Fresh's soul on My Cloud, as the result invited.
  expect((await onCloud("PATCH", `/api/bots/${fresh.id}`, { soul: "Fresh, written on My Cloud." })).status).toBe(200);
  const second = await copyNow();
  expect(second, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect((await botOn(onCloud, fresh.id))?.soul, "My Cloud's own edit stays").toBe("Fresh, written on My Cloud.");
  expect(second.theirs).toContain("Fresh");
  expect((await botOn(onCloud, plain.id))?.soul, "and what nobody changed there arrives").toBe("Plain, written here.");
  expect(second.theirs).not.toContain("Plain");
}, hostTimeout(600_000));

it("a routine of two bots, one nobody wrote to, arrives with both bots", async () => {
  const { local, onCloud } = fx;
  const helper = (await local("POST", "/api/bots", { name: "Helper" })).body.bot as Bot;
  expect((await local("PATCH", `/api/bots/${helper.id}`, { soul: "You help." })).status).toBe(200);
  const quiet = (await local("POST", "/api/bots", { name: "Quiet" })).body.bot as Bot;
  const made = await local("POST", "/api/routines", { name: "Pair report", prompt: "Report.", botId: helper.id, botIds: [helper.id, quiet.id], schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 15 });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const routine = (made.body.routine ?? made.body) as { id: string; botIds?: string[] };
  expect(routine.botIds).toEqual([helper.id, quiet.id]);

  const done = await copyNow();
  expect(done, fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(await botOn(onCloud, quiet.id), "the bot nobody wrote to goes with its routine").toBeDefined();
  const there = ((await onCloud("GET", "/api/routines")).body.routines as Array<{ id: string; enabled: boolean; botIds?: string[] }>).find((entry) => entry.id === routine.id);
  expect(there).toMatchObject({ enabled: false, botIds: [helper.id, quiet.id] });
}, hostTimeout(600_000));

it("a conversation setting cleared on My Cloud stays cleared", async () => {
  const { local, onCloud } = fx;
  const sleepy = (await local("POST", "/api/bots", { name: "Sleepy" })).body.bot as Bot;
  expect((await local("PATCH", `/api/bots/${sleepy.id}`, { soul: "You rest." })).status).toBe(200);
  const until = Date.now() + 7 * 86_400_000;
  expect((await local("PATCH", `/api/bots/${sleepy.id}/tasks/${sleepy.threadId}`, { snoozedUntil: until })).status).toBe(200);
  const snoozed = async () => ((await botOn(onCloud, sleepy.id)) as unknown as { tasks?: Array<{ threadId: string; snoozedUntil?: number }> })?.tasks?.find((task) => task.threadId === sleepy.threadId)?.snoozedUntil;

  expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(await snoozed(), "it arrives with the conversation").toBe(until);
  expect((await onCloud("PATCH", `/api/bots/${sleepy.id}/tasks/${sleepy.threadId}`, { snoozedUntil: null })).status).toBe(200);
  expect(await snoozed()).toBeUndefined();
  expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done", left: [] });
  expect(await snoozed(), "cleared there, it is not set again").toBeUndefined();
}, hostTimeout(600_000));

it("a move of another account the Admin paused does not hold a copy to this account's My Cloud, and no button is off without a reason", async () => {
  writeFileSync(fx.journalFile, JSON.stringify({ v: 1, phase: "copy", paused: true, frozenAt: Date.now() - 60_000, startedAt: Date.now() - 120_000,
    cloud: { origin: "https://omb-u-other.fly.dev", account: "acct-other" } }));
  try {
    expect(fx.copy.state(), "the copy runs").toMatchObject({ available: true });
    expect(fx.copy.state().held).toBeUndefined();
    expect(await copyNow(), fx.logs()).toMatchObject({ phase: "done" });
  } finally { rmSync(fx.journalFile, { force: true }); }
}, hostTimeout(600_000));
