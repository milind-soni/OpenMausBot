// Copy my bots to My Cloud and the Chief, end to end on a fresh My Cloud each time (scripts/testing/cloud-send-fixture.ts):
// this computer's own MausBot takes the Chief's role there only where nothing at all was done. A starter the person
// changed (its colour, its voice, its approval) or a login saved there is something done: My Cloud's Chief stays.
// server/cloud-copy.e2e.test.ts has the place where nothing was done. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Listed = { id: string; defaultBot?: unknown; chiefOfStaff?: boolean };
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
