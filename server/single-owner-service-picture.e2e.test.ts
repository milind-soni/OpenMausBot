// Real server e2e under OMB_LOOPBACK_TRUST=service: on a single-owner self-hosted server, the Chief of Staff
// updates its own and a teammate's profile pictures via propose_profile from the owner's signed-in 1:1 chat
// (with Undo), while session-less loopback turns and multi-person servers stay blocked.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("avatar-bytes")]);

let fixture: VerificationServer;
let child: ChildProcess | undefined;
let url: string;
let dataDir: string;
let planPath: string;
let chief: { id: string; threadId: string };
let teammate: { id: string; threadId: string };
let ownerToken: string;
const plans: Record<string, { script: unknown[] }> = {};

const api = async (method: string, path: string, body?: unknown, status = 200, token?: string) => {
  const response = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(status);
  return result;
};

const providerTurns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
  ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];

const results = (turn: any) => turn.evidence.filter((entry: any) => entry.step).map((entry: any) => ({
  tool: entry.step.tool,
  isError: Boolean(entry.response.error || entry.response.result?.isError),
  text: (entry.response.result?.content ?? []).map((part: any) => part.text).join("\n") || JSON.stringify(entry.response.error ?? null),
}));

const idle = () => expect.poll(
  async () => (await api("GET", "/api/bots", undefined, 200, ownerToken)).bots.every((one: any) => !one.busy),
  { timeout: 20_000 },
).toBe(true);

const finished = async (key: string) => {
  let turn: any;
  await expect.poll(() => (turn = providerTurns().find((candidate) => candidate.planKey === key)) !== undefined, { timeout: 30_000 }).toBe(true);
  await idle();
  return turn;
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  ({ url, dataDir } = fixture.info);
  planPath = join(dataDir, "room-plan.json");

  const createdChief = (await api("POST", "/api/bots", { name: "ChiefBot" }, 201)).bot;
  const createdTeammate = (await api("POST", "/api/bots", { name: "BuilderBot" }, 201)).bot;
  chief = { id: createdChief.id, threadId: createdChief.threadId };
  teammate = { id: createdTeammate.id, threadId: createdTeammate.threadId };

  const opened = await api("POST", "/api/auth/pairing", { label: "Owner browser", scopes: ["admin", "client"] });
  ownerToken = (await api("POST", "/api/auth/pair", { code: opened.code })).token;

  plans[chief.id] = { script: [] };
  writeFileSync(planPath, JSON.stringify(plans));

  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const saved = readRegistry(dataDir).bots;
  for (const record of saved) {
    if (record.id === chief.id) record.chiefOfStaff = true;
    record.approvalMode = "full";
    record.autoApprove = false;
    for (const task of record.tasks ?? []) {
      task.approvalMode = "full";
      task.autoApprove = false;
    }
  }
  writeRegistry(dataDir, { bots: saved });

  const env = verificationServerEnvironment({ OMB_LOOPBACK_TRUST: "service" }, dataDir, Number(new URL(url).port));
  const log = openSync(fixture.info.logPath, "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(env), { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", log, log] });
  closeSync(log);
  for (const deadline = Date.now() + 25_000; ;) {
    if (child.exitCode !== null) throw new Error(`restarted server exited; see ${fixture.info.logPath}`);
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`restarted server did not start; see ${fixture.info.logPath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}, 90_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
});

it("Chief of Staff updates own and teammate avatars via propose_profile on a single-owner service-trust server (with Undo), while unsigned loopback and shared servers stay blocked", async () => {
  const workspace = join(dataDir, "workspaces", chief.id);
  mkdirSync(workspace, { recursive: true });
  const chiefFace = join(workspace, "chief.png");
  const teammateFace = join(workspace, "builder.png");
  writeFileSync(chiefFace, PNG);
  writeFileSync(teammateFace, PNG);

  // 1. Verified owner signed-in 1:1 conversation with Chief of Staff succeeds for both teammate and self.
  plans[chief.id]!.script.push({
    key: "OWNER-AVATARS",
    match: ["OWNER-AVATARS"],
    reply: "Done: OWNER-AVATARS",
    steps: [
      { tool: "propose_profile", arguments: { for_bot_id: teammate.id, title: "Lead Builder", picture: teammateFace, reason: "Owner requested team avatars" } },
      { tool: "propose_profile", arguments: { picture: chiefFace, reason: "Owner requested Chief avatar" } },
    ],
  });
  writeFileSync(planPath, JSON.stringify(plans));
  await api("POST", `/api/bots/${chief.id}/messages`, {
    threadId: chief.threadId,
    sendId: "owner-send-avatars-001",
    text: "OWNER-AVATARS: set our profile pictures.",
  }, 202, ownerToken);

  const [teammateRes, chiefRes] = results(await finished("OWNER-AVATARS"));
  expect(teammateRes).toMatchObject({ isError: false, text: expect.stringContaining("Give BuilderBot the picture builder.png") });
  expect(chiefRes).toMatchObject({ isError: false, text: expect.stringContaining("Give ChiefBot the picture chief.png") });

  const botsAfter = (await api("GET", "/api/bots", undefined, 200, ownerToken)).bots as any[];
  const updatedTeammate = botsAfter.find((one) => one.id === teammate.id);
  const updatedChief = botsAfter.find((one) => one.id === chief.id);
  expect(updatedTeammate).toMatchObject({ title: "Lead Builder", avatarUrl: expect.stringMatching(/^\/api\/attachments\/[\w-]+\.png$/), avatarCrop: "circle" });
  expect(updatedChief).toMatchObject({ avatarUrl: expect.stringMatching(/^\/api\/attachments\/[\w-]+\.png$/), avatarCrop: "circle" });

  // Undo restores the teammate's mascot face.
  const msgs = (await api("GET", `/api/threads/${chief.threadId}/messages?limit=50`, undefined, 200, ownerToken)).messages as any[];
  const teammatePictureCard = msgs.find((m) => m.card?.appSettingRequest?.settingId === "bots.picture" && String(m.card.subtitle).includes("BuilderBot"));
  expect(teammatePictureCard).toBeDefined();
  await api("POST", `/api/threads/${chief.threadId}/undo`, { requestId: teammatePictureCard.card.requestId }, 200, ownerToken);
  const revertedTeammate = ((await api("GET", "/api/bots", undefined, 200, ownerToken)).bots as any[]).find((one) => one.id === teammate.id);
  expect(revertedTeammate).toMatchObject({ avatarUrl: null, avatarCrop: "mascot" });

  // 2. Session-less loopback guarded turn on the same service-trust server is refused.
  const guardedTask = (await api("POST", `/api/bots/${chief.id}/tasks`, { title: "Loopback task" }, 201)).task;
  const page = await api("GET", `/api/threads/${guardedTask.threadId}/messages?limit=0`);
  plans[chief.id]!.script.push({
    key: "LOOPBACK-GUARDED",
    match: ["LOOPBACK-GUARDED"],
    reply: "Done: LOOPBACK-GUARDED",
    steps: [
      { tool: "propose_profile", arguments: { for_bot_id: teammate.id, picture: teammateFace, reason: "Loopback attempt" }, expectError: true },
    ],
  });
  writeFileSync(planPath, JSON.stringify(plans));
  await api("POST", `/api/bots/${chief.id}/messages/guarded`, {
    threadId: guardedTask.threadId,
    sendId: "slackjob_loopback_001",
    text: "LOOPBACK-GUARDED: try setting avatar without owner session",
    expectedActiveLeafId: page.activeLeafId ?? null,
    expectedApprovalMode: "full",
  }, 202);
  const [loopbackRes] = results(await finished("LOOPBACK-GUARDED"));
  expect(loopbackRes).toMatchObject({ isError: true, text: expect.stringContaining("Settings change only in the owner's own conversation.") });

  // 3. Once members are added (shared server), even the admin's chat keeps settings changes locked.
  await api("PATCH", "/api/config", { signIn: { admins: [], members: ["teammate@example.test"] } }, 200, ownerToken);
  plans[chief.id]!.script.push({
    key: "SHARED-SERVER",
    match: ["SHARED-SERVER"],
    reply: "Done: SHARED-SERVER",
    steps: [
      { tool: "propose_profile", arguments: { for_bot_id: teammate.id, picture: teammateFace, reason: "Shared server attempt" }, expectError: true },
    ],
  });
  writeFileSync(planPath, JSON.stringify(plans));
  await api("POST", `/api/bots/${chief.id}/messages`, {
    threadId: chief.threadId,
    sendId: "owner-send-avatars-002",
    text: "SHARED-SERVER: try setting avatar after adding members.",
  }, 202, ownerToken);
  const [sharedRes] = results(await finished("SHARED-SERVER"));
  expect(sharedRes).toMatchObject({ isError: true, text: expect.stringContaining("Bots can't change settings on this server.") });
}, 90_000);
