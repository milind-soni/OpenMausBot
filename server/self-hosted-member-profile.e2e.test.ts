// A real self-hosted server (no Cloud role) with an owner and two invited people: whose profile is whose. The server's
// one profile in config.json is the owner's and stays theirs; each signed-in member keeps an About me and a picture of
// their own, saved through PUT /api/me, and a bot in a member's own conversation is told theirs, never the owner's. The
// engine is the synthetic ACP CLI in its echo mode, so this proves the plumbing, not a model's judgement.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { botAvatarUrlFromStoredPath } from "../shared/bot-avatar.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

const BOSS = "boss@example.invalid";
const JO = "jo@example.invalid";
const RAY = "ray@example.invalid";
// Never calls /api/config or /api/me anywhere in this file: their first ever request is a conversation, so no record of
// them exists when their first turn runs.
const KIM = "kim@example.invalid";
const OWNER_ABOUT = "OWNER-ABOUT-MARKER: the owner lives in Kuala Lumpur.";
const JO_ABOUT = "JO-ABOUT-MARKER: Jo keeps bees in Penang.";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let BASE = "";
let child: ChildProcess;
let home = "";
let log = "";
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, as?: string): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const configFile = () => join(home, ".openmausbot", "config.json");
const serverProfile = () => (JSON.parse(readFileSync(configFile(), "utf8")) as { profile?: Record<string, string> }).profile ?? {};

async function waitFor<T>(read: () => Promise<T | null | undefined> | T | null | undefined, ms = 30_000): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function makeBot(name: string) {
  const created = await api("POST", "/api/bots", { name }, BOSS);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId: "echo", model: "fake-model" } }, BOSS);
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function told(botId: string, threadId: string, text: string, as: string): Promise<string> {
  const sent = await api("POST", `/api/bots/${botId}/messages`, { text, threadId }, as);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  const reply = await waitFor(async () => {
    const { body } = await api("GET", `/api/threads/${threadId}/messages?limit=200`, undefined, BOSS);
    const messages = (body.messages ?? []) as Array<{ role: string; text?: string }>;
    const asked = messages.findIndex((message) => message.role === "user" && message.text?.includes(text));
    if (asked < 0) return null;
    const answered = messages.slice(asked + 1).filter((message) => message.role === "bot" && message.text);
    return answered.length ? answered : null;
  }, 90_000);
  expect(reply, `no reply in ${threadId}:\n${log.slice(-4_000)}`).not.toBeNull();
  return JSON.stringify(reply);
}

async function configFrames(as: string, make: () => Promise<unknown>, ms = 30_000): Promise<Record<string, any>[]> {
  const stop = new AbortController();
  const res = await fetch(`${BASE}/api/events`, { headers: { authorization: `Bearer ${tokens[as]}` }, signal: stop.signal });
  expect(res.ok, `no stream for ${as}`).toBe(true);
  const frames: Record<string, any>[] = [];
  const reading = (async () => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffered += decoder.decode(value, { stream: true });
        for (const line of buffered.split("\n")) {
          const body = line.startsWith("data:") ? line.slice(5).trim() : "";
          if (!body) continue;
          try {
            const frame = JSON.parse(body) as Record<string, any>;
            if (frame.kind === "config") frames.push(frame);
          } catch { /* a partial line: the next chunk completes it */ }
        }
        buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
      }
    } catch { /* aborted */ }
  })();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await make();
  await waitFor(() => (frames.length ? frames : null), ms);
  stop.abort();
  await reading;
  return frames;
}

async function upload(as: string): Promise<string> {
  const res = await fetch(`${BASE}/api/attachments`, { method: "POST", headers: { "content-type": "image/png", authorization: `Bearer ${tokens[as]}` }, body: new Uint8Array(PNG) });
  expect(res.status, await res.clone().text()).toBe(201);
  const url = botAvatarUrlFromStoredPath(((await res.json()) as { path: string }).path);
  expect(url, "the upload must be addressable as a profile picture").not.toBeNull();
  return url!;
}

posixOnly("each signed-in member of a self-hosted server keeps their own About me and photo", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-member-profile-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      // RAY is an admin here, and an invited admin still keeps a profile of their own.
      signIn: { admins: [BOSS, RAY], members: [JO, KIM] },
      profile: { name: "The Owner", email: BOSS, aboutMe: OWNER_ABOUT },
      instances: {
        echo: { driver: "customAcp", environment: { FAKE_ACP_MODELS: "fake-model", FAKE_ACP_MODE: "echo-gated" }, config: { cli: FAKE_CLI, fullAuto: false } },
      },
    }));
    const role = (email: string) => (email === JO || email === KIM ? ["client"] as const : ["admin", "client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, JO, RAY, KIM]) tokens[email] = registry.issue({ label: `${email.split("@")[0]}'s laptop`, email, scopes: [...role(email)] }).token;
    // A device paired with a code and no address: the owner's, so it still changes the owner's profile photo.
    tokens.device = registry.issue({ label: "iPhone", scopes: ["admin", "client"] }).token;
    registry.close();

    const port = await freePortBlock([0, 1]);
    BASE = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        // The admins this server starts with, so a patch that asks for a different list is refused by the environment.
        OMB_SIGNIN_EMAILS: [BOSS, RAY].join(","),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const up = await waitFor(async () => {
      try { return (await fetch(`${BASE}/api/health`)).ok || null; } catch { return null; }
    }, 30_000);
    expect(up, `server never came up:\n${log}`).toBe(true);

    const bot = await makeBot("Helpdesk Otter");
    Object.assign(ids, { bot: bot.id, ownerThread: bot.threadId });
  }, 180_000);

  afterAll(async () => {
    child?.kill("SIGTERM");
    await waitForExit(child);
    if (home) await removeTempDir(home);
  });

  it("shows a member their own profile and never the owner's About me or address", async () => {
    const mine = await api("GET", "/api/config", undefined, JO);
    expect(mine.status).toBe(200);
    expect(mine.body.ownProfile).toBe(true);
    expect(mine.body.profile).toEqual({ name: "", email: JO, aboutMe: "" });
    expect(JSON.stringify(mine.body)).not.toContain("OWNER-ABOUT-MARKER");
    expect(JSON.stringify(mine.body)).not.toContain(BOSS);
  });

  it("shows an invited admin their own profile too, and the owner's stays the owner's", async () => {
    const theirs = await api("GET", "/api/config", undefined, RAY);
    expect(theirs.status).toBe(200);
    expect(theirs.body.ownProfile).toBe(true);
    expect(theirs.body.profile).toEqual({ name: "", email: RAY, aboutMe: "" });
    expect(JSON.stringify(theirs.body.profile)).not.toContain("OWNER-ABOUT-MARKER");
    const owners = await api("GET", "/api/config", undefined, BOSS);
    expect(owners.body.ownProfile).toBeUndefined();
    expect(owners.body.profile).toMatchObject({ name: "The Owner", email: BOSS, aboutMe: OWNER_ABOUT });
  });

  it("saves a member's own name, About me and photo through their own route, leaving the server's profile alone", async () => {
    const avatarUrl = await upload(JO);
    const saved = await api("PUT", "/api/me", { name: "Jo", aboutMe: JO_ABOUT, avatarUrl }, JO);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ name: "Jo", email: JO, aboutMe: JO_ABOUT, avatarUrl });
    expect((await api("GET", "/api/me", undefined, JO)).body).toMatchObject({ name: "Jo", aboutMe: JO_ABOUT, avatarUrl });
    expect((await api("GET", "/api/config", undefined, JO)).body.profile).toMatchObject({ name: "Jo", email: JO, aboutMe: JO_ABOUT, avatarUrl });
    expect(serverProfile()).toMatchObject({ name: "The Owner", email: BOSS, aboutMe: OWNER_ABOUT });
    expect(serverProfile().avatarUrl ?? "").toBe("");
    expect((await api("GET", "/api/config", undefined, RAY)).body.profile, "one member's is not another's").toMatchObject({ aboutMe: "" });
  });

  it("sends an invited admin's Settings save to their own profile, never the server's one", async () => {
    const saved = await api("PUT", "/api/config", { profile: { aboutMe: "RAY-ABOUT-MARKER: Ray cycles to work." } }, RAY);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await api("GET", "/api/config", undefined, RAY)).body.profile.aboutMe).toBe("RAY-ABOUT-MARKER: Ray cycles to work.");
    expect(serverProfile().aboutMe, "the owner's is untouched").toBe(OWNER_ABOUT);
    expect((await api("GET", "/api/config", undefined, JO)).body.profile.aboutMe).toBe(JO_ABOUT);
    expect((await api("GET", "/api/profile/learned", undefined, RAY)).body.learned, "the learned list is the server's one About me").toEqual([]);
  });

  it("refuses a member's invalid name through Settings, rather than clearing the name they had", async () => {
    const named = await api("PUT", "/api/config", { profile: { name: "Ray" } }, RAY);
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect((await api("GET", "/api/me", undefined, RAY)).body.displayName, "a name that fits saves").toBe("Ray");
    const refused = await api("PUT", "/api/config", { profile: { name: "x".repeat(61) } }, RAY);
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect((await api("GET", "/api/me", undefined, RAY)).body.displayName, "the name they had is still theirs").toBe("Ray");
    expect((await api("PUT", "/api/config", { profile: { name: "" } }, RAY)).status, "a blank name still clears it").toBe(200);
    expect((await api("GET", "/api/me", undefined, RAY)).body.displayName).toBe("");
  });

  it("saves no part of a member's profile when the rest of their patch is refused", async () => {
    const before = (await api("GET", "/api/config", undefined, RAY)).body.profile;
    const refused = await api("PUT", "/api/config", { profile: { name: "Raymond", aboutMe: "RAY-NOT-SAVED-MARKER" }, signIn: { admins: [BOSS] } }, RAY);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe("signin_env");
    expect((await api("GET", "/api/config", undefined, RAY)).body.profile, "the profile they had is still theirs").toEqual(before);
    expect((await api("GET", "/api/me", undefined, RAY)).body.displayName).toBe(before.name);
    const alone = await api("PUT", "/api/config", { profile: { name: "Ray" } }, RAY);
    expect(alone.status, "a profile-only save still works").toBe(200);
    expect((await api("GET", "/api/me", undefined, RAY)).body.displayName).toBe("Ray");
    expect((await api("PUT", "/api/config", { profile: { name: "" } }, RAY)).status).toBe(200);
  });

  it("holds a member's About me through Settings to the length it is kept at", async () => {
    const tooLong = await api("PUT", "/api/config", { profile: { aboutMe: "x".repeat(4_001) } }, RAY);
    expect(tooLong.status, JSON.stringify(tooLong.body)).toBe(400);
    expect((await api("GET", "/api/config", undefined, RAY)).body.profile.aboutMe, "and nothing was written").toBe("RAY-ABOUT-MARKER: Ray cycles to work.");
    const full = await api("PUT", "/api/config", { profile: { aboutMe: "x".repeat(4_000) } }, RAY);
    expect(full.status, "4,000 characters stay valid").toBe(200);
    expect((await api("PUT", "/api/config", { profile: { aboutMe: "RAY-ABOUT-MARKER: Ray cycles to work." } }, RAY)).status).toBe(200);
  });

  it("keeps the owner's own save on the server's one profile, and a paired device's photo with it", async () => {
    const saved = await api("PUT", "/api/config", { profile: { name: "The Owner", email: BOSS, aboutMe: `${OWNER_ABOUT} Updated.` } }, BOSS);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(serverProfile().aboutMe).toBe(`${OWNER_ABOUT} Updated.`);
    const avatarUrl = await upload("device");
    const photo = await api("PUT", "/api/config", { profile: { avatarUrl } }, "device");
    expect(photo.status, JSON.stringify(photo.body)).toBe(200);
    expect(serverProfile().avatarUrl).toBe(avatarUrl);
    expect((await api("GET", "/api/config", undefined, JO)).body.profile.aboutMe, "still the member's own").toBe(JO_ABOUT);
  });

  it("tells a bot the member's About me in their own conversation, and the owner's in the owner's", async () => {
    const opened = await api("POST", `/api/bots/${ids.bot}/tasks`, { title: "Jo's errand" }, JO);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const joThread = opened.body.task.threadId as string;
    const joTold = await told(ids.bot, joThread, "What do you know about me?", JO);
    expect(joTold).toContain("JO-ABOUT-MARKER");
    expect(joTold).not.toContain("OWNER-ABOUT-MARKER");
    const ownerTold = await told(ids.bot, ids.ownerThread, "What do you know about me?", BOSS);
    expect(ownerTold).toContain("OWNER-ABOUT-MARKER");
    expect(ownerTold).not.toContain("JO-ABOUT-MARKER");
  }, 240_000);

  it("gives the owner's own paired device the server's profile in a conversation a member started", async () => {
    const opened = await api("POST", `/api/bots/${ids.bot}/tasks`, { title: "Jo's shared errand" }, JO);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const threadId = opened.body.task.threadId as string;
    expect(await told(ids.bot, threadId, "Jo writes first here.", JO)).toContain("JO-ABOUT-MARKER");
    const deviceTold = await told(ids.bot, threadId, "What do you know about me?", "device");
    expect(deviceTold).toContain("OWNER-ABOUT-MARKER");
    expect(deviceTold, "the member who started the conversation keeps their own").not.toContain("JO-ABOUT-MARKER");
  }, 240_000);

  it("sends a member's own profile on their live stream too, never the owner's", async () => {
    const frames = await configFrames(JO, () => api("PUT", "/api/me", { aboutMe: JO_ABOUT }, JO));
    expect(frames.length, `no config frame reached the member:\n${log.slice(-2_000)}`).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame.ownProfile, "the mark their client needs to keep saving to their own profile").toBe(true);
      expect(frame.profile).toMatchObject({ email: JO, aboutMe: JO_ABOUT });
      expect(JSON.stringify(frame)).not.toContain("OWNER-ABOUT-MARKER");
      expect(JSON.stringify(frame)).not.toContain(BOSS);
    }
  }, 120_000);

  it("sends an invited admin their own profile on their stream, and the owner's stream stays the owner's", async () => {
    const mine = await configFrames(RAY, () => api("PUT", "/api/me", { aboutMe: "RAY-ABOUT-MARKER: Ray fixes bikes." }, RAY));
    expect(mine.length, `no config frame reached the invited admin:\n${log.slice(-2_000)}`).toBeGreaterThan(0);
    for (const frame of mine) {
      expect(frame.ownProfile).toBe(true);
      expect(frame.profile).toMatchObject({ email: RAY, aboutMe: "RAY-ABOUT-MARKER: Ray fixes bikes." });
      expect(JSON.stringify(frame), "an admin-scoped member is still not shown the owner's About me").not.toContain("OWNER-ABOUT-MARKER");
    }
    const owners = await configFrames(BOSS, () => api("PUT", "/api/config", { profile: { aboutMe: OWNER_ABOUT } }, BOSS));
    expect(owners.length, `no config frame reached the owner:\n${log.slice(-2_000)}`).toBeGreaterThan(0);
    for (const frame of owners) {
      expect(frame.ownProfile, "the owner has no profile of their own: the server's one is theirs").toBeUndefined();
      expect(frame.profile).toMatchObject({ email: BOSS, aboutMe: OWNER_ABOUT });
    }
  }, 120_000);

  it("tells a bot nothing of the owner's in a member's first ever conversation, before any record of them exists", async () => {
    // A record of a member is written when their own session reads or saves a profile. A member who holds a token and
    // opens a conversation without ever doing that must still not have the owner's About me stand in for theirs.
    const opened = await api("POST", `/api/bots/${ids.bot}/tasks`, { title: "Kim's first errand" }, KIM);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const told_ = await told(ids.bot, opened.body.task.threadId as string, "What do you know about me?", KIM);
    expect(told_, "the owner's About me must not stand in for a member's").not.toContain("OWNER-ABOUT-MARKER");
    expect(told_, "nor another member's").not.toContain("JO-ABOUT-MARKER");
    expect(told_).not.toContain(BOSS);
  }, 240_000);

  it("gives a room turn the About me of the member whose line it answers, never the owner's", async () => {
    const room = await api("POST", "/api/groups", { memberIds: [ids.bot], name: "Front desk" }, BOSS);
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const threadId = room.body.group.threads?.[0]?.threadId ?? room.body.group.threadId as string;
    expect(threadId, JSON.stringify(room.body.group)).toBeTruthy();
    const sent = await api("POST", `/api/groups/${room.body.group.id}/messages`, { text: "What do you know about me?", threadId }, JO);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const reply = await waitFor(async () => {
      const { body } = await api("GET", `/api/threads/${threadId}/messages?limit=200`, undefined, BOSS);
      const messages = (body.messages ?? []) as Array<{ role: string; text?: string }>;
      const answered = messages.filter((message) => message.role === "bot" && message.text);
      return answered.length ? JSON.stringify(answered) : null;
    }, 120_000);
    expect(reply, `no room reply:\n${log.slice(-4_000)}`).not.toBeNull();
    expect(reply).toContain("JO-ABOUT-MARKER");
    expect(reply, "the owner's About me is not handed to the member who wrote").not.toContain("OWNER-ABOUT-MARKER");
  }, 240_000);
});
