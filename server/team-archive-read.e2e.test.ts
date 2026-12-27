import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ADA = { email: "ada@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };

let room = "";
let fx: CloudSendFixture, team: CloudTeamFixture;
const token: Record<string, string> = {};
const roomBots: string[] = [];

const as = (who: string, method: string, path: string, body?: unknown) => team.as(token[who]!, method, path, body);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ env: { OMB_BUG_REPORT_URL: "http://127.0.0.1:9/devs-sink" }, onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-1", name: "Acme" } });
  team = fx.team!;
  for (const [who, member] of Object.entries({ ada: ADA, bob: BOB })) {
    const paired = await team.pair(member);
    expect(paired.token, JSON.stringify(paired.body)).toBeTruthy();
    token[who] = paired.token!;
  }
  const levels = { everyone: "none", people: { [BOB.email]: "chat" } };
  for (const name of ["Kiwi", "Pip"]) {
    const created = await as("ada", "POST", "/api/bots", { name });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    roomBots.push(created.body.bot.id);
    expect((await as("ada", "PUT", `/api/bots/${created.body.bot.id}/access`, levels)).status).toBe(200);
  }
  const made = await as("ada", "POST", "/api/groups", { memberIds: roomBots, name: "Launch", setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  room = made.body.group.id;
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
});

describe("manual archive on a Team Cloud", () => {
  const unread = async (who: string, threadId: string) => {
    const groups = (await as(who, "GET", "/api/bots")).body.groups as Array<{ id: string; tasks: Array<{ threadId: string; unread?: boolean }> }>;
    return groups.find((group) => group.id === room)!.tasks.find((task) => task.threadId === threadId)!.unread;
  };

  it("clears only the archiver's room thread mark", async () => {
    const created = await as("bob", "POST", `/api/groups/${room}/tasks`, { activate: false });
    const threadId = created.body.task.threadId as string;
    for (const who of ["bob", "ada"]) {
      expect((await as(who, "POST", `/api/groups/${room}/read`, { threadId, unread: true })).status).toBe(200);
    }
    const path = `/api/groups/${room}/tasks/${threadId}`;
    expect((await as("ada", "PATCH", path, { archivedAt: Date.now() })).status).toBe(200);
    expect((await as("ada", "PATCH", path, { archivedAt: null })).status).toBe(200);
    expect(await unread("bob", threadId)).toBe(true);
    expect(await unread("ada", threadId)).toBeFalsy();
  });

  it.each([false, true])("recovers only unchanged room reads on restart (older writer: %s)", async (rollback) => {
    const created = await as("bob", "POST", `/api/groups/${room}/tasks`, { activate: false });
    const threadId = created.body.task.threadId as string;
    for (const who of ["bob", "ada"]) {
      expect((await as(who, "POST", `/api/groups/${room}/read`, { threadId, unread: true })).status).toBe(200);
    }
    const dir = join(team.home, ".openmausbot");
    const file = join(dir, "room-reads.json");
    const journal = join(dir, "archive-reads");
    const path = `/api/groups/${room}/tasks/${threadId}`;
    renameSync(file, file + ".saved");
    mkdirSync(file);
    try {
      expect((await as("ada", "PATCH", path, { archivedAt: Date.now() })).status).toBe(200);
      expect(readdirSync(journal)).toHaveLength(1);
    } finally {
      rmdirSync(file);
      renameSync(file + ".saved", file);
    }
    if (rollback) {
      const { reads } = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ version: 1, reads }));
    }
    await team.relaunch();
    expect(readdirSync(journal)).toEqual([]);
    expect((await as("ada", "PATCH", path, { archivedAt: null })).status).toBe(200);
    expect(await unread("bob", threadId)).toBe(true);
    expect(Boolean(await unread("ada", threadId))).toBe(rollback);
  }, hostTimeout(180_000));
});
