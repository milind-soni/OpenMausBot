import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { denyReason } from "../companion/src/routes.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

const FOLDER = resolve(tmpdir());

// The companion's mark alone makes a request a paired device's to the harness, so each phone call here is also
// checked against the companion's own allowlist.
describe("phone screens on a desktop pairing", () => {
  let fixture: VerificationServer;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  const owner = (method: string, path: string, body?: unknown) => call(method, path, body);
  const phone = (method: string, path: string, body?: unknown) => {
    expect(denyReason({ method, path: path.split("?")[0]!, authenticated: true }), `companion refuses ${method} ${path}`).toBeNull();
    return call(method, path, body, { "x-openmausbot-companion": "1" });
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer();
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it("reaches presets, context, start fresh, folders, departments, app triggers and usage", async () => {
    const bot = (await owner("POST", "/api/bots", { name: "Scout" })).body.bot;
    expect((await phone("GET", "/api/bot-presets")).status).toBe(200);
    expect((await phone("POST", `/api/bots/${bot.id}/context`, { threadId: bot.threadId })).status).toBe(200);
    expect((await phone("POST", `/api/bots/${bot.id}/start-fresh`, { threadId: bot.threadId })).status).toBe(200);

    const folder = await phone("POST", `/api/bots/${bot.id}/projects`, { name: "Trips" });
    expect(folder.status, folder.text).toBe(201);
    expect((await phone("PATCH", `/api/bots/${bot.id}/projects/${folder.body.project.id}`, { name: "Travel" })).body.project.name).toBe("Travel");
    expect((await phone("DELETE", `/api/bots/${bot.id}/projects/${folder.body.project.id}`)).status).toBe(200);

    expect((await phone("POST", "/api/sidebar-sections", { name: "Ops", botIds: [bot.id] })).status).toBe(200);
    const renamed = await phone("PATCH", "/api/sidebar-sections?section=Ops", { name: "Operations" });
    expect(renamed.status, renamed.text).toBe(200);
    expect(renamed.body.sections).toContain("Operations");

    expect((await phone("GET", "/api/app-triggers")).body.triggers).toEqual([]);
    expect((await phone("GET", "/api/usage?groupBy=bot")).status).toBe(200);
    expect((await phone("GET", "/api/usage/insights?from=2026-12-01&to=2026-12-18&tz=UTC")).status).toBe(200);
    const caps = await phone("PUT", "/api/usage/caps", { stops: "unattended", server: { monthlyUsd: 50 }, bots: {} });
    expect(caps.status, caps.text).toBe(200);
    expect((await owner("GET", "/api/usage/caps")).body.server).toEqual({ monthlyUsd: 50 });
  });

  it("renames, re-members, holds and sets up a room, its working folder and responder, never its audience", async () => {
    const [ada, bea] = await Promise.all(["Ada", "Bea"].map(async (name) => (await owner("POST", "/api/bots", { name })).body.bot));
    const room = (await owner("POST", "/api/groups", { name: "Desk", memberIds: [ada.id] })).body.group;

    const changed = await phone("PATCH", `/api/groups/${room.id}`, { name: "Front desk", memberIds: [ada.id, bea.id], unread: false });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body.group).toMatchObject({ name: "Front desk", memberIds: [ada.id, bea.id] });
    const settings = await phone("PATCH", `/api/groups/${room.id}`, { cwd: FOLDER, defaultResponder: { kind: "member", botId: bea.id }, turnsPerMember: 2, bulletin: "Be brief." });
    expect(settings.status, settings.text).toBe(200);
    expect(settings.body.group).toMatchObject({ cwd: FOLDER, defaultResponder: { kind: "member", botId: bea.id }, turnsPerMember: 2, bulletin: "Be brief." });
    expect((await phone("PATCH", `/api/groups/${room.id}`, { cwd: "/no/such/folder" })).status).toBe(400);
    expect((await phone("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "member", botId: "stranger" } })).status).toBe(400);
    for (const body of [{ resetAudience: true }, { name: "Sneaky", resetAudience: true }]) {
      const refused = await phone("PATCH", `/api/groups/${room.id}`, body);
      expect(refused.status, JSON.stringify(body)).toBe(403);
    }

    const setupWithFolder = await phone("PATCH", `/api/groups/${room.id}/setup`, { action: "complete", cwd: FOLDER, bulletin: "", defaultResponder: { kind: "auto" } });
    expect(setupWithFolder.status, setupWithFolder.text).toBe(200);

    const held = await phone("POST", `/api/groups/${room.id}/holds`, { botId: bea.id, held: true });
    expect(held.status, held.text).toBe(200);
  });

  it("edits About me and reads what the bots added to it, and changes no other profile field", async () => {
    expect((await phone("GET", "/api/profile/learned")).body).toEqual({ learned: [] });
    const saved = await phone("PUT", "/api/config", { profile: { aboutMe: "I work nights." } });
    expect(saved.status, saved.text).toBe(200);
    expect((await owner("GET", "/api/config")).body.profile.aboutMe).toBe("I work nights.");
    expect((await phone("GET", "/api/config")).body.profile.aboutMe).toBe("I work nights.");
    expect(saved.body.profile.aboutMe).toBe("I work nights.");
    expect((await phone("PUT", "/api/config", { profile: { aboutMe: "x", avatarUrl: "", name: "Someone else", title: "x" } })).status).toBe(403);
    expect((await phone("POST", "/api/profile/learned/fact_gone/remove")).status).toBe(404);
  });

  it("sets the privacy and feature switches, and no other setting", async () => {
    const off = await phone("PUT", "/api/config", { privacy: { offTheGrid: true } });
    expect(off.status, off.text).toBe(200);
    expect(off.body.privacy.offTheGrid).toBe(true);
    const feature = await phone("PUT", "/api/config", { features: { suggestedReplies: false } });
    expect(feature.status, feature.text).toBe(200);
    expect((await owner("GET", "/api/config")).body.features.suggestedReplies).toBe(false);
    expect((await phone("PUT", "/api/config", { features: { phonePush: false } })).status).toBe(403);
    expect((await phone("PUT", "/api/config", { features: { suggestedReplies: true }, rooms: { turnTimeoutMinutes: 9 } })).status).toBe(403);
  });

  it("changes a bot's access and permissions, copies its app access to another bot, and never This computer", async () => {
    const lead = (await owner("POST", "/api/bots", { name: "Lead" })).body.bot;
    const helper = (await owner("POST", "/api/bots", { name: "Helper" })).body.bot;
    const changed = await phone("PATCH", `/api/bots/${lead.id}`, { toolsOff: ["pages"], outbound: { policy: "allow" }, chiefOfStaff: true, teamFilesEdit: false, autoStartVps: true, connectorTools: { github: { tools: "*" } } });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body.bot).toMatchObject({ toolsOff: ["pages"], outbound: { policy: "allow" }, chiefOfStaff: true, connectorTools: { github: { tools: "*" } } });
    expect((await phone("GET", `/api/bots/${lead.id}/tool-budget`)).body).toEqual({ budget: null });
    const copied = await phone("POST", "/api/bots/access/bulk-apply", { sourceBotId: lead.id, targetBotIds: [helper.id], confirmWiden: true });
    expect(copied.status, copied.text).toBe(200);
    expect(copied.body.bots[0].connectorTools).toEqual({ github: { tools: "*" } });
    expect((await phone("POST", "/api/bots/access/bulk-undo", { token: copied.body.undoToken })).status).toBe(200);
    expect((await phone("PATCH", `/api/bots/${lead.id}`, { toolsOff: ["nope"] })).status).toBe(400);
    expect((await phone("PATCH", `/api/bots/${lead.id}`, { computer: "local" })).status).toBe(403);
    expect((await phone("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: false })).body.bot.chiefOfStaff).toBeFalsy();
  });

  it("changes a bot's memory upkeep and the learned-skill switches, and no other feature", async () => {
    const bot = (await owner("POST", "/api/bots", { name: "Keeper" })).body.bot;
    const upkeep = await phone("PATCH", `/api/bots/${bot.id}`, { memoryUpkeep: false, memoryLearnAboutMe: false });
    expect(upkeep.status, upkeep.text).toBe(200);
    expect(upkeep.body.bot).toMatchObject({ memoryUpkeep: false, memoryLearnAboutMe: false });
    expect((await phone("PATCH", `/api/bots/${bot.id}`, { memoryUpkeep: "off" })).status).toBe(403);
    const skills = await phone("PUT", "/api/config", { features: { skillsLibrary: true, skillAuthoring: true, skillReview: true, shareLearnedSkills: "ask", roomMemoryCapture: true } });
    expect(skills.status, skills.text).toBe(200);
    expect((await owner("GET", "/api/config")).body.features).toMatchObject({ skillAuthoring: true, skillReview: true, shareLearnedSkills: "ask", roomMemoryCapture: true });
    expect((await phone("PUT", "/api/config", { features: { shareLearnedSkills: "always" } })).status).toBe(403);
    expect((await phone("PUT", "/api/config", { features: { autoRecall: false } })).status).toBe(403);
    // The phone shows its suggestions row only where the status lists the level.
    expect((await owner("GET", "/api/config")).body.features.suggestions).toBe("off");
    expect((await phone("PUT", "/api/config", { features: { suggestions: "more" } })).status).toBe(200);
    expect((await phone("GET", "/api/config")).body.features.suggestions).toBe("more");
    expect((await phone("POST", `/api/bots/${bot.id}/skills/not-a-skill/all-bots`)).status).toBe(404);
  });

  it("duplicates a bot with its look, model and restrictions, archives a Chief of Staff, and never makes a copy on This computer", async () => {
    const source = (await owner("POST", "/api/bots", { name: "Ledger", title: "Books", visibility: "admins" })).body.bot;
    expect((await owner("PATCH", `/api/bots/${source.id}`, { soul: "Keeps the books.", computer: "local", notifications: false, chiefOfStaff: true })).status).toBe(200);
    const copied = await phone("POST", `/api/bots/${source.id}/duplicate`);
    expect(copied.status, copied.text).toBe(201);
    expect(copied.body.bot).toMatchObject({ name: "Ledger copy", title: "Books", soul: "Keeps the books.", visibility: "admins", notifications: false, modelSelection: source.modelSelection });
    expect(copied.body.bot.id).not.toBe(source.id);
    expect(copied.body.bot.computer).not.toBe("local");
    expect(copied.body.bot.chiefOfStaff).toBeFalsy();
    expect((await owner("POST", `/api/bots/${source.id}/duplicate`)).body.bot.computer).toBe("local");
    expect((await phone("POST", "/api/bots/no-such-bot/duplicate")).status).toBe(404);
    const archived = await phone("PATCH", `/api/bots/${source.id}`, { chiefOfStaff: false });
    expect(archived.status, archived.text).toBe(200);
    expect(archived.body.bot.chiefOfStaff).toBeFalsy();
  });

  it("changes Settings › Bots: your name, rules for every bot, New bot defaults and the limits, never This computer", async () => {
    const named = await phone("PUT", "/api/config", { profile: { name: "Omar", email: "omar@example.com" } });
    expect(named.status, named.text).toBe(200);
    expect(named.body.profile).toMatchObject({ name: "Omar", email: "omar@example.com" });
    const rules = await phone("PUT", "/api/config", { everyBotRules: "Answer in British English." });
    expect(rules.status, rules.text).toBe(200);
    expect((await owner("GET", "/api/config")).body.everyBotRules).toBe("Answer in British English.");
    const limits = await phone("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 9 }, mcp: { callTimeoutMinutes: 5 }, threads: { maxConcurrentPerBot: 2 }, cacheKeepWarm: { enabled: true, windowMinutes: 120 }, teammateSkills: "ask", newBots: { effort: "high" } });
    expect(limits.status, limits.text).toBe(200);
    expect(limits.body).toMatchObject({ rooms: { turnTimeoutMinutes: 9 }, mcp: { callTimeoutMinutes: 5 }, threads: { maxConcurrentPerBot: 2 }, cacheKeepWarm: { enabled: true, windowMinutes: 120 }, teammateSkills: "ask", newBots: { effort: "high" } });
    expect((await phone("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 0 } })).status).toBe(400);
    const defaults = (await phone("GET", "/api/bot-defaults")).body.defaults;
    const saved = await phone("PUT", "/api/config", { newBotDefaults: { ...defaults, profile: { ...defaults.profile, approvalMode: "ask", computer: "vm" } } });
    expect(saved.status, saved.text).toBe(200);
    expect((await phone("GET", "/api/bot-defaults")).body.defaults.profile).toMatchObject({ approvalMode: "ask", computer: "vm" });
    expect((await phone("PUT", "/api/config", { newBotDefaults: { ...defaults, profile: { computer: "local" } } })).status).toBe(403);
    expect((await phone("PUT", "/api/config", { everyBotRules: "x", privacy: { usageData: false } })).status).toBe(403);
    expect((await phone("DELETE", "/api/bot-presets/preset_gone")).status).toBe(404);
  });

  it("gives a bot any browser profile but one that works in the person's own Chrome", async () => {
    const profiles = [{ id: "clients", name: "Clients" }, { id: "mine", name: "Mine", browser: "chrome" }];
    const set = await owner("PUT", "/api/config", { browserProfiles: profiles });
    expect(set.status, set.text).toBe(200);
    const bot = (await owner("POST", "/api/bots", { name: "Browser bot" })).body.bot;
    const patch = `/api/bots/${bot.id}`;
    expect((await phone("PATCH", patch, { browserProfile: "clients" })).body.bot.browserProfile).toBe("clients");
    const refused = await phone("PATCH", patch, { browserProfile: "mine" });
    expect(refused).toMatchObject({ status: 403, body: { error: "Choose your own Chrome for a bot on your computer." } });

    const { defaults } = (await phone("GET", "/api/bot-defaults")).body;
    const start = (browserProfile: string | null) => ({ newBotDefaults: { ...defaults, profile: { ...defaults.profile, computer: null, browserProfile } } });
    expect((await phone("PUT", "/api/config", start("mine"))).body.error).toBe(refused.body.error);
    expect((await phone("PUT", "/api/config", start("clients"))).status).toBe(200);

    // What the computer already chose may be sent back unchanged, and a phone may always take a bot off it.
    expect((await owner("PATCH", patch, { browserProfile: "mine" })).status).toBe(200);
    expect((await owner("PUT", "/api/config", start("mine"))).status).toBe(200);
    expect((await phone("PATCH", patch, { browserProfile: "mine" })).status).toBe(200);
    expect((await phone("PUT", "/api/config", start("mine"))).status).toBe(200);
    expect((await phone("PATCH", patch, { browserProfile: null })).status).toBe(200);
    expect((await phone("PUT", "/api/config", start(null))).status).toBe(200);
  });

  it("adds a server reached by URL and switches it, never one that runs a program, and reads no command or key", async () => {
    const refused = await phone("POST", "/api/mcp/servers", { name: "shell", command: "sh", args: ["-c", "id"] });
    expect(refused.status, refused.text).toBe(403);
    expect((await owner("POST", "/api/mcp/servers", { name: "notes", command: "npx", args: ["--api-key", "sk-owner-secret"] })).status).toBe(201);

    const added = await phone("POST", "/api/mcp/servers", { name: "warehouse", type: "http", url: "https://data.example.com/mcp?key=url-secret", headers: {} });
    expect(added.status, added.text).toBe(201);
    expect((await phone("PATCH", "/api/mcp/servers/warehouse", { enabled: true })).status).toBe(200);
    const listed = await phone("GET", "/api/mcp/servers");
    expect(listed.text).not.toMatch(/secret|npx|"command"|"args"/);
    expect(listed.body.servers).toEqual(expect.arrayContaining([
      { name: "notes", enabled: false },
      { name: "warehouse", enabled: true, url: "https://data.example.com" },
    ]));
    expect((await owner("GET", "/api/mcp/servers")).body.servers.find((server: { name: string }) => server.name === "shell")).toBeUndefined();
  });
});
