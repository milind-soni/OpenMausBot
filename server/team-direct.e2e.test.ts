import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("keeps a direct exchange between the two people across retries, reads and member removal", async () => {
  const fx = await launchCloudSendFixture({ onePasswordToken: "ops_fake-direct-" + randomUUID(), team: { id: "team-direct", name: "Acme", alone: true } });
  try {
    const team = fx.team!;
    const a = "alex@acme.test", b = "ben@acme.test";
    const alice = (await team.pair({ email: a, role: "member" })).token!;
    const ben = (await team.pair({ email: b, role: "member" })).token!;
    const owner = (await team.pair({ email: "olive@acme.test", role: "owner" })).token!;
    const path = "/api/team/direct";
    const list = (token: string) => team.as(token, "GET", path);
    const see = (token: string, peer: string) => team.as(token, "GET", path + "?peer=" + encodeURIComponent(peer));
    const post = (token: string, body: Record<string, unknown>) => team.as(token, "POST", path, body);
    const message = { peer: b, text: "Private budget Kestrel91 @everyone", nonce: randomUUID() };
    expect((await post(alice, message)).status).toBe(200);
    expect((await post(alice, message)).status).toBe(200);
    expect((await post(alice, { ...message, sender: b })).status).toBe(400);
    expect((await post(alice, { ...message, peer: a })).status).toBe(404);
    expect((await post(alice, { ...message, peer: "gone@acme.test" })).status).toBe(404);
    expect((await post(alice, { ...message, text: "  " })).status).toBe(400);
    const rows = (await see(ben, a)).body.messages;
    expect(rows).toMatchObject([{ mine: false, text: message.text }]);
    expect((await see(alice, b)).body.messages).toMatchObject([{ mine: true, text: message.text }]);
    expect((await list(ben)).body.chats).toMatchObject([{ email: a, unread: true, last: { text: message.text, mine: false } }]);
    expect((await list(alice)).body.chats).toMatchObject([{ email: b, last: { text: message.text, mine: true } }]);
    expect((await list(owner)).body.chats).toEqual([]);
    for (const peer of [a, b]) expect((await see(owner, peer)).body.messages).toEqual([]);
    for (const token of [alice, ben, owner]) {
      for (const route of ["/api/bots?messages=1", "/api/search?q=Kestrel91", "/api/inbox", "/api/notifications"]) {
        expect(JSON.stringify((await team.as(token, "GET", route)).body)).not.toContain("Kestrel91");
      }
    }
    expect((await post(alice, { ...message, nonce: randomUUID(), text: "Second" })).status).toBe(200);
    expect((await post(ben, { peer: a, through: rows[0].id })).status).toBe(200);
    expect((await list(ben)).body.chats[0].unread).toBe(true);
    const latest = (await see(ben, a)).body.messages.at(-1);
    expect((await post(ben, { peer: a, through: latest.id })).status).toBe(200);
    expect((await list(ben)).body.chats[0].unread).toBe(false);
    expect((await post(ben, { peer: a, text: "Got it", nonce: randomUUID() })).status).toBe(200);
    expect((await list(alice)).body.chats[0].unread).toBe(true);
    expect((await team.as(alice, "GET", path + "?peer=" + encodeURIComponent(b) + "&before=" + latest.id)).body.messages).toHaveLength(1);
    expect((await team.signed("POST", "/api/cloud/team/member-left", { email: b })).status).toBe(200);
    expect((await see(alice, b)).status).toBe(404);
    expect((await list(alice)).body.chats).toEqual([]);
    expect((await list(ben)).status).not.toBe(200);
    const rejoined = (await team.pair({ email: b, role: "member" })).token!;
    expect((await see(rejoined, a)).body.messages).toEqual([]);
  } finally {
    await fx.close();
  }
}, hostTimeout(180_000));
