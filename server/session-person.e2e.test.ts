// Who a session says is signed in, and the conversation that person's blank chat makes, on a real My Cloud and Team Cloud.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { cloudPairingSignature } from "./cloud-home.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: CloudSendFixture;
beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-${randomBytes(8).toString("hex")}`, team: { id: "team-person", name: "Acme" } });
}, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); });

async function signInToMyCloud(claims: object) {
  const body = JSON.stringify({ label: "Fixture", ttlSeconds: 60, ...claims });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const post = async (path: string, sent: string, headers: object) => {
    const answer = await fetch(`${fx.cloudBase}${path}`, { method: "POST", headers: { ...fx.edge, "content-type": "application/json", ...headers }, body: sent });
    expect(answer.status, `${path}: ${await answer.clone().text()}`).toBe(200);
    return answer;
  };
  const grant = await (await post("/api/cloud/pairing", body, { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
    "x-omb-cloud-signature": `v1=${cloudPairingSignature(fx.secret, timestamp, nonce, body)}` })).json() as { code?: string; credential?: string };
  const paired = await post("/api/auth/pair", JSON.stringify({ code: grant.code ?? grant.credential, cookie: true, ...(grant.code ? {} : { browser: true, attemptId: randomBytes(12).toString("base64url") }) }), {});
  const cookie = paired.headers.getSetCookie().map((set) => set.split(";")[0]).join("; ");
  const session = await (await fetch(`${fx.cloudBase}/api/auth/session`, { headers: { cookie } })).json();
  expect(session).toMatchObject({ kind: "session" });
  return session as { id: string; person?: string };
}

it("names a My Cloud's owner the same at every sign-in, from the desktop app and from a browser", async () => {
  const first = await signInToMyCloud({}), again = await signInToMyCloud({});
  const browser = await signInToMyCloud({ purpose: "browser", owner: "owner@example.test" });
  expect(new Set([first.id, again.id, browser.id]).size).toBe(3);
  expect(first.person).toBeTruthy();
  expect([again.person, browser.person]).toEqual([first.person, first.person]);
}, hostTimeout(60_000));

it("tells a team's members apart, and makes one conversation per blank chat for each of them, across a restart", async () => {
  const team = fx.team!;
  const signIn = async (email: string, role: "owner" | "member" = "member") => (await team.pair({ email, role })).token!;
  const olive = await signIn("olive@acme.test", "owner"), rui = await signIn("rui@acme.test"), marta = await signIn("marta@acme.test"), ruiAgain = await signIn("Rui@acme.test");
  const person = async (token: string) => (await team.as(token, "GET", "/api/auth/session")).body.person as string;
  expect(await person(ruiAgain)).toBe(await person(rui));
  expect(new Set([await person(olive), await person(rui), await person(marta)]).size).toBe(3);

  const scout = (await team.as(olive, "POST", "/api/bots", { name: "Scout", visibility: "everyone" })).body.bot as { id: string };
  const blankChat = randomUUID();
  const make = async (token: string, sendId?: string) => {
    const made = await team.as(token, "POST", `/api/bots/${scout.id}/tasks`, { sendId, requireSavedModel: true });
    expect([200, 201], JSON.stringify(made.body)).toContain(made.status);
    return made.body.task.threadId as string;
  };
  const [first, atOnce] = await Promise.all([make(rui, blankChat), make(ruiAgain, blankChat)]);
  expect(atOnce).toBe(first);
  expect(await make(marta, blankChat), "another person's blank chat").not.toBe(first);
  expect(await make(rui), "a client that names no blank chat").not.toBe(await make(rui));

  await team.relaunch();
  expect(await make(rui, blankChat)).toBe(first);
}, hostTimeout(120_000));
