import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { startFakeConnectedApps } from "./testing/fake-connected-apps.ts";

it("applies independent creation templates through the real isolated HTTP routes", async () => {
  const fixture = await launchVerificationServer();
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json() as any;
    expect(response.status, JSON.stringify(data)).toBe(status);
    return data;
  };
  try {
    const original = (await api("GET", "/api/bots")).bots;
    const skill = { name: "fixture-skill", description: "Synthetic", source: "fixture", enabled: false,
      warnings: [], text: "---\nname: fixture-skill\ndescription: Synthetic\n---\nFixture instructions." };
    const defaults = {
      profile: { name: "", title: "Template", description: "Description", soul: "Standing instructions",
        notifications: false, computer: "off", approvalMode: "ask", mascotExpression: null,
        toolScope: { allow: ["native:*", "mcp:agents:*"], deny: ["native:bash"] } },
      memory: { "MEMORY.md": "Synthetic default memory" }, skills: [skill],
      routines: [{ name: "Review", prompt: "Review status", enabled: false, pauseAfterFiring: true,
        schedule: { type: "daily", time: "09:00", weekdays: [1] } }],
    };
    await api("PATCH", "/api/config", { newBotDefaults: defaults });
    expect((await api("GET", "/api/bots")).bots).toEqual(original.map((bot: any) => ({ ...bot, asOf: expect.any(String) })));
    expect((await api("GET", "/api/bot-defaults")).defaults).toEqual(defaults);
    const first = (await api("POST", "/api/bots", {}, 201)).bot;
    const second = (await api("POST", "/api/bots", { name: "Second" }, 201)).bot;
    expect(first.name.length).toBeGreaterThan(0);
    for (const bot of [first, second]) {
      expect(bot).toMatchObject({ title: "Template", soul: "Standing instructions", notifications: false, computer: "off", toolScope: defaults.profile.toolScope });
      const memory = await api("GET", `/api/bots/${bot.id}/memory/file?path=MEMORY.md`);
      expect(JSON.stringify(memory)).toContain("Synthetic default memory");
      expect((await api("GET", `/api/bots/${bot.id}/skills`)).skills).toHaveLength(1);
    }
    const routines = (await api("GET", "/api/routines")).routines;
    expect(routines.filter((routine: any) => [first.id, second.id].includes(routine.botId))).toHaveLength(2);
    expect(routines.every((routine: any) => !routine.enabled)).toBe(true);
    expect(routines.filter((routine: any) => [first.id, second.id].includes(routine.botId)).every((routine: any) => routine.pauseAfterFiring === true)).toBe(true);
    const explicit = (await api("POST", "/api/bots", { title: "", settings: { description: "", computer: null, notifications: true } }, 201)).bot;
    expect(explicit).toMatchObject({ title: "", description: "", notifications: true });
    expect(explicit.computer ?? null).toBe(null);
    const overridden = (await api("POST", "/api/bots", { name: "Custom tools", settings: { toolScope: { allow: ["native:read"] } } }, 201)).bot;
    expect(overridden.toolScope).toEqual({ allow: ["native:read"] });
    expect((await api("GET", "/api/bot-defaults")).defaults.profile.toolScope).toEqual(defaults.profile.toolScope);
    const optOut = (await api("POST", "/api/bots", { useDefaults: false, name: "Resolved draft" }, 201)).bot;
    expect(optOut.title).toBe("");
    expect(optOut).not.toHaveProperty("toolScope");
    expect((await api("GET", `/api/bots/${optOut.id}/skills`)).skills).toHaveLength(0);
    const restricted = (await api("POST", "/api/bots", { useDefaults: false, name: "Restricted draft", visibility: "admins" }, 201)).bot;
    expect(restricted.visibility).toBe("admins");
    const beforeInvalid = (await api("GET", "/api/bots")).bots.length;
    await api("POST", "/api/bots", { name: "Invalid audience", visibility: { people: 42 } }, 400);
    expect((await api("GET", "/api/bots")).bots.length).toBe(beforeInvalid);
    await api("POST", "/api/bots", { useDefaults: "false" }, 400);
    await api("POST", "/api/bots", { name: 42 }, 400);
    await api("POST", "/api/bots", { settings: null }, 400);
    await api("POST", "/api/bots", { settings: { approvalMode: "unknown" } }, 400);
    const blank = (await api("POST", "/api/bots", { name: "", section: null }, 201)).bot;
    expect(blank.name).not.toBe("");
    expect(blank.section ?? "").toBe("");
    for (const body of [null, [], {}, { source: 42 }, { source: "x".repeat(2001) }]) {
      await api("POST", "/api/bot-defaults/skills/preview", body, 400);
      await api("POST", `/api/bots/${first.id}/skill-template`, body, 400);
    }
    for (const body of [null, [], {}, { profile: {}, prompt: 42 }]) {
      await api("POST", "/api/bot-defaults/avatar", body, 400);
    }
    await api("PATCH", "/api/config", { browserProfiles: [{ id: "fixture-profile", name: "Fixture profile" }] });
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { browserProfile: "fixture-profile" } } });
    await api("PATCH", "/api/config", { browserProfiles: [] });
    expect((await api("GET", "/api/bot-defaults")).defaults.profile.browserProfile).toBeUndefined();
    expect((await api("POST", "/api/bots", { name: "After profile removal" }, 201)).bot.browserProfile).toBeUndefined();
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { voiceNotes: false, voiceNoteEveryReply: true } } });
    expect((await api("POST", "/api/bots", { name: "Quiet" }, 201)).bot).toMatchObject({ voiceNotes: false, voiceNoteEveryReply: true });
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { voiceNoteEveryReply: false } } });
    expect((await api("POST", "/api/bots", { name: "Never every reply" }, 201)).bot.voiceNoteEveryReply).toBe(false);
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { voiceNoteEveryReply: null } } });
    expect((await api("POST", "/api/bots", { name: "Follows Voice" }, 201)).bot.voiceNoteEveryReply).toBeUndefined();
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { voiceNotes: true } } });
    expect((await api("POST", "/api/bots", { name: "Voice notes on" }, 201)).bot.voiceNotes).toBe(true);
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { voiceNotes: "off" } } }, 400);
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { approvalMode: "full" } } });
    expect((await api("POST", "/api/bots", {}, 201)).bot.approvalMode).toBe("full");
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { approvalMode: "custom" } } });
    const count = (await api("GET", "/api/bots")).bots.length;
    await api("POST", "/api/bots", {}, 403);
    expect((await api("GET", "/api/bots")).bots).toHaveLength(count);
    expect((await api("POST", "/api/bots", { settings: { approvalMode: "ask" } }, 201)).bot.approvalMode).toBe("ask");
  } finally { await fixture.close(); }
}, 90_000);

it("gives new bots the saved app and phone limits, and keeps them editable after an app is disconnected", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { gmail: true };
  const fixture = await launchVerificationServer({ ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token });
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json() as any;
    expect(response.status, JSON.stringify(data)).toBe(status);
    return data;
  };
  try {
    const gmail = { tools: ["GMAIL_FETCH_EMAILS"] };
    const slack = { tools: "*" };
    const limits = { connectorTools: { gmail, slack }, phoneApps: { calendar: "read" } };
    await api("PATCH", "/api/config", { newBotDefaults: { profile: limits } });
    const bot = (await api("POST", "/api/bots", {}, 201)).bot;
    expect(bot).toMatchObject(limits);
    expect((await api("POST", "/api/bots", { useDefaults: false, name: "Draft", settings: limits }, 201)).bot).toMatchObject(limits);

    await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { gmail: { tools: "*" }, slack } });
    await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { gmail, slack, notion: { tools: "*" } } }, 400);
    await api("PATCH", `/api/bots/${bot.id}`, { connectorTools: { gmail, slack: { tools: ["SLACK_SEND_MESSAGE"] } } }, 400);

    await api("PATCH", "/api/config", { newBotDefaults: { profile: { connectorTools: null, phoneApps: null } } });
    const saved = (await api("GET", "/api/bot-defaults")).defaults.profile;
    expect(saved).not.toHaveProperty("connectorTools");
    expect(saved).not.toHaveProperty("phoneApps");
    const free = (await api("POST", "/api/bots", { name: "Free" }, 201)).bot;
    expect(free).not.toHaveProperty("connectorTools");
    expect(free).not.toHaveProperty("phoneApps");
  } finally { await fixture.close(); await apps.close(); }
}, 90_000);
