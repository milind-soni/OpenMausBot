// Copy my bots to My Cloud and the Chief, end to end on a fresh My Cloud each time (scripts/testing/cloud-send-fixture.ts):
// this computer's own MausBot takes the Chief's role there only where nothing at all was done. A starter the person
// changed (its colour, its voice, its approval) or a login saved there is something done: My Cloud's Chief stays.
// server/cloud-copy.e2e.test.ts has the place where nothing was done. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Listed = { id: string; name?: string; hidden?: boolean; defaultBot?: unknown; chiefOfStaff?: boolean };
const chiefs = async (side: Side) => ((await side("GET", "/api/bots")).body.bots as Listed[]).filter((bot) => bot.chiefOfStaff).map((bot) => bot.id);

/** A fresh My Cloud, something done there by `there`, then a copy of this computer's MausBot: who is Chief there after. */
async function copiedAfter(there: (fx: CloudSendFixture, starter: string) => Promise<void>) {
  const fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-chief-${randomBytes(8).toString("hex")}` });
  try {
    const mine = ((await fx.local("GET", "/api/bots")).body.bots as Listed[]).find((bot) => bot.defaultBot)!;
    // The person used this computer's MausBot, so a copy brings it.
    expect((await fx.local("PATCH", `/api/bots/${mine.id}`, { soul: "Answer briefly." })).status).toBe(200);
    const [starter] = await chiefs(fx.onCloud);
    expect(starter).toBeDefined();
    await there(fx, starter!);
    await fx.call("cloud-copy:start", "local");
    await expect.poll(() => fx.copy.state().running, { timeout: 240_000, interval: 250 }).toBe(false);
    expect(fx.copy.view(), fx.logs()).toMatchObject({ phase: "done" });
    expect(((await fx.onCloud("GET", "/api/bots")).body.bots as Listed[]).map((bot) => bot.id), "the MausBot arrived").toContain(mine.id);
    return { starter: starter!, mine: mine.id, chiefs: await chiefs(fx.onCloud) };
  } finally { await fx.close(); }
}

it("a starter whose colour was changed on My Cloud stays its Chief", async () => {
  const after = await copiedAfter(async (fx, starter) => {
    expect((await fx.onCloud("PATCH", `/api/bots/${starter}`, { color: "teal" })).status).toBe(200);
  });
  expect(after.chiefs).toEqual([after.starter]);
}, hostTimeout(600_000));

it("a login saved on My Cloud keeps its Chief", async () => {
  const after = await copiedAfter(async (fx) => {
    expect((await fx.onCloud("POST", "/api/logins", { site: "crm.example.test", username: "ops", password: `cloud-${randomBytes(4).toString("hex")}` })).status).toBe(201);
  });
  expect(after.chiefs).toEqual([after.starter]);
}, hostTimeout(600_000));

it("a profile filled in on My Cloud keeps its Chief", async () => {
  const after = await copiedAfter(async (fx) => {
    expect((await fx.onCloud("PATCH", "/api/config", { profile: { aboutMe: "I run a small studio." } })).status).toBe(200);
  });
  expect(after.chiefs).toEqual([after.starter]);
}, hostTimeout(600_000));

it("a room made on My Cloud keeps its Chief", async () => {
  const after = await copiedAfter(async (fx, starter) => {
    const room = await fx.onCloud("POST", "/api/groups", { name: "Studio", memberIds: [starter] });
    expect(room.status, JSON.stringify(room.body)).toBeLessThan(300);
  });
  expect(after.chiefs).toEqual([after.starter]);
}, hostTimeout(600_000));

it("a My Cloud from before copies (it takes a move, and does not say it knows a copy) is sent nothing and needs its update; updated, the copy makes this computer's MausBot its one Chief", async () => {
  const fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-chief-${randomBytes(8).toString("hex")}` });
  try {
    const mine = ((await fx.local("GET", "/api/bots")).body.bots as Listed[]).find((bot) => bot.defaultBot)!;
    expect((await fx.local("PATCH", `/api/bots/${mine.id}`, { soul: "Answer briefly." })).status).toBe(200);
    const [starter] = await chiefs(fx.onCloud);
    const before = (await fx.onCloud("GET", "/api/bots")).body.bots as Listed[];
    // Every release before copies answers this (v0.1.201 to v0.1.206): a move, and nothing about a copy.
    fx.intercept = (url) => (new URL(url).pathname === "/.well-known/openmausbot/environment"
      ? new Response(JSON.stringify({ capabilities: { cloudHome: true, move: 1 } }), { status: 200, headers: { "content-type": "application/json" } }) : null);
    try {
      await fx.call("cloud-copy:start", "local");
      await expect.poll(() => fx.copy.state().running, { timeout: 120_000, interval: 250 }).toBe(false);
    } finally { fx.intercept = null; }
    expect(fx.copy.view(), fx.logs()).toMatchObject({ phase: "failed", error: "My Cloud needs an update before it can receive bots from this computer. It updates by itself; try again later." });
    expect((await fx.onCloud("GET", "/api/bots")).body.bots, "My Cloud has what it had: no second MausBot").toEqual(before.map((bot) => ({ ...bot, asOf: expect.any(String) })));

    await fx.call("cloud-copy:start", "local");
    await expect.poll(() => fx.copy.state().running, { timeout: 240_000, interval: 250 }).toBe(false);
    expect(fx.copy.view(), fx.logs()).toMatchObject({ phase: "done" });
    const after = (await fx.onCloud("GET", "/api/bots")).body.bots as Listed[];
    expect(after.map((bot) => bot.id), "the MausBot arrived").toContain(mine.id);
    expect(await chiefs(fx.onCloud), "this computer's MausBot is the one Chief").toEqual([mine.id]);
    expect(after.filter((bot) => bot.defaultBot).map((bot) => bot.id), "and the one MausBot").toEqual([mine.id]);
    expect(starter).not.toBe(mine.id);
    expect(after.filter((bot) => !bot.hidden && bot.name === mine.name).map((bot) => bot.id), "one MausBot, not two: the starter nobody used is put away").toEqual([mine.id]);
  } finally { await fx.close(); }
}, hostTimeout(600_000));
