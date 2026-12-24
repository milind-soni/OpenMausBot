import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("isolates Team Cloud private chats, authorizes shared group turns and stops accepting a signed-out member", async () => {
  const fixture = await launchCloudSendFixture({
    onePasswordToken: "fixture-" + randomUUID(),
    team: { id: "team-telegram", name: "Test team", env: { OMB_BOT_BOX: "0", OMB_TEST_TELEGRAM: "1" },
      execArgv: ["--import", new URL("./testing/fake-telegram.mjs", import.meta.url).href] },
  });
  try {
    const team = fixture.team!;
    const admin = (await team.pair({ email: "owner@sample.test", role: "owner" })).token!;
    const member = (await team.pair({ email: "member@sample.test", role: "member" })).token!;
    const api = async (token: string, body?: unknown, status = 200) => {
      const response = await team.as(token, body ? "POST" : "GET", "/api/telegram", body);
      expect(response.status, JSON.stringify(response.body)).toBe(status);
      return response.body;
    };
    const file = (name: string) => join(team.home, ".openmausbot", name);
    const outbox = file("telegram-outbox.jsonl");
    const sent = () => existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    let next = 0;
    const inbox: unknown[] = [];
    const send = (id: number, text: string, group = false) => {
      inbox.push({ update_id: ++next, message: {
        date: Math.floor(Date.now() / 1000), text, from: { id, is_bot: false, username: "user" + id },
        chat: group ? { id: -22, type: "group", title: "Test group" } : { id, type: "private" },
      } });
      writeFileSync(file("telegram-inbox.json"), JSON.stringify(inbox));
    };
    const poll = { timeout: hostTimeout(40_000), interval: 150 };
    const pair = async (token: string, id: number, url: string) => {
      send(id, "/start " + new URL(url).searchParams.get("start"));
      const code = () => sent().find(item => item.chat_id === id && item.text?.includes("pairing code"))?.text.match(/\d{6}/)?.[0];
      await expect.poll(code, poll).toBeTruthy();
      return api(token, { action: "pair", code: code() });
    };
    const connect = { action: "connect", token: "123456789:abcdefghijklmnopqrstuvwxyz123456789" };
    await api(member, connect, 400);
    const shared = (await team.as(admin, "POST", "/api/bots", { name: "Scout", visibility: "everyone" })).body.bot;
    const ownerLink = await api(admin, connect);
    expect(await api(member)).not.toHaveProperty("startUrl");
    const first = await pair(admin, 101, ownerLink.startUrl);
    expect(first.manager).toBe(true);
    expect(first.groupBots.map((bot: { id: string }) => bot.id)).toContain(shared.id);
    const second = await pair(member, 102, (await api(member, { action: "join" })).startUrl);
    expect(second).toMatchObject({ state: "connected", account: "@user102", manager: false });
    expect(second.botId).not.toBe(first.botId);
    expect(second.groups).toBeUndefined();
    await api(member, { action: "group", botId: shared.id }, 400);
    await api(member, { action: "removeBot" }, 400);
    await api(admin, { action: "group", botId: first.botId }, 400);
    const replies = (id: number) => sent().filter(item => item.chat_id === id && item.text?.includes("hello from fake claude")).length;
    send(102, "private request");
    await expect.poll(() => replies(102), poll).toBe(1);
    const dm = (await api(member)).threadId;
    expect(dm).toBeTruthy();
    const rows = (token: string, thread: string) => team.as(token, "GET", "/api/threads/" + thread + "/messages?limit=40");
    expect((await rows(admin, dm)).status).not.toBe(200);
    expect(JSON.stringify((await rows(member, dm)).body)).toContain("private request");
    const command = (await api(admin, { action: "group", botId: shared.id })).groupCommand;
    send(101, command, true);
    send(102, "/ask@FixtureMausBot shared request", true);
    await expect.poll(() => replies(-22), poll).toBe(1);
    const group = (await api(admin)).groups[0];
    expect(group.threadId).not.toBe(dm);
    const transcript = (await rows(admin, group.threadId)).body;
    expect(JSON.stringify(transcript)).toContain("shared request");
    expect(JSON.stringify(transcript)).not.toContain("private request");
    expect(transcript.messages.find((row: { role: string }) => row.role === "user").sender.id).toBeTruthy();
    expect((await rows(member, group.threadId)).status).toBe(200);
    await team.relaunch();
    expect(await api(member)).toMatchObject({ state: "connected", threadId: dm });
    send(102, "/ask@FixtureMausBot continued", true);
    await expect.poll(() => replies(-22), poll).toBe(2);
    expect((await api(admin)).groups[0].threadId).toBe(group.threadId);
    expect((await team.as(member, "POST", "/api/auth/logout", {})).status).toBeLessThan(300);
    send(102, "@FixtureMausBot ignored", true);
    send(102, "ignored in private");
    send(101, "/status");
    await expect.poll(() => sent().at(-1)?.text, poll).toContain("ready");
    expect(sent().filter(item => item.action === "typing")).toHaveLength(3);
    expect((await api(admin, { action: "removeBot" })).state).toBe("off");
  } finally { await fixture.close(); }
}, hostTimeout(200_000));
