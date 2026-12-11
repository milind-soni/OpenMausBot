// A Chief of Staff turns skills on and off for several teammates in one skill_manage call, through the real server
// and its injected tools; only the provider's planning is scripted. One receipt card lists them all, and one Undo puts
// every one back. A bot that is not a Chief cannot do it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

it("turns named skills on and off across a Chief's teammates with one call, and one Undo puts them all back", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const plans: Record<string, { turns: unknown[] }> = {};
  const providerTurns = (): Array<{ botId: string; evidence: Array<{ step?: unknown; response: any }> }> => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const enabled = async (bot: { id: string }, name: string) =>
    ((await api("GET", `/api/bots/${bot.id}/skills`)).skills as any[]).find((skill) => skill.name === name)?.enabled;
  const run = async (bot: { id: string; activeTaskId: string }, text: string, steps: unknown[], ends = "settled") => {
    const before = providerTurns().length;
    (plans[bot.id] ??= { turns: [] }).turns.push({ steps, reply: `Done: ${text}` });
    writeFileSync(planPath, JSON.stringify(plans));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text);
    await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(before + 1);
    expect((await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "25")).status).toBe(ends);
    return providerTurns().slice(before)[0]!.evidence.filter((entry) => entry.step).map((entry) => entry.response.result.content[0].text as string);
  };
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Does ${name} the way this person likes.\n---\n\n# ${name}\n\nFollow the person's steps.\n`;
  try {
    const chief = (await cli("new-bot", "--name", "Clive", "--section", "Operations")).bot;
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    const ada = (await cli("new-bot", "--name", "Ada", "--section", "Operations")).bot;
    const bea = (await cli("new-bot", "--name", "Bea", "--section", "Operations")).bot;
    await api("PATCH", "/api/config", { features: { skillAuthoring: true } });

    await run(ada, "Save my research skill, and keep it off for now.", [
      { tool: "skill_manage", arguments: { action: "create", skill_md: skillMd("research"), source: "conversation" }, expectError: false },
      { tool: "skill_manage", arguments: { action: "disable", skill_name: "research" }, expectError: false },
    ]);
    await run(bea, "Save my lint skill.", [
      { tool: "skill_manage", arguments: { action: "create", skill_md: skillMd("lint"), source: "conversation" }, expectError: false },
    ]);
    expect([await enabled(ada, "research"), await enabled(bea, "lint")]).toEqual([false, true]);

    const [refused] = await run(ada, "Turn off Bea's lint skill.", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [{ bot_id: bea.id, skill_name: "lint", on: false }] }, expectError: true },
    ]);
    expect(refused).toContain("Only a Chief of Staff");
    expect(await enabled(bea, "lint")).toBe(true);

    const [changed] = await run(chief, "Turn on Ada's research skill and turn off Bea's lint skill.", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [
        { bot_id: ada.id, skill_name: "research", on: true },
        { bot_id: bea.id, skill_name: "lint", on: false },
      ] }, expectError: false },
    ]);
    expect(changed).not.toContain("confirmation card");
    expect([await enabled(ada, "research"), await enabled(bea, "lint")]).toEqual([true, false]);

    const receipts = ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((message) => message.card?.skillRequest);
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0].card;
    expect(receipt).toMatchObject({ autoApplied: true, answered: "allow", skillRequest: { teammates: [
      { botId: ada.id, botName: "Ada", name: "research", action: "enable" },
      { botId: bea.id, botName: "Bea", name: "lint", action: "disable" },
    ] } });

    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: receipt.requestId })).toMatchObject({ ok: true, undone: true });
    expect([await enabled(ada, "research"), await enabled(bea, "lint")]).toEqual([false, true]);

    // The server's teammateSkills, changed with no restart: "ask" always waits on the card, "off" refuses.
    const research = [{ tool: "skill_manage", arguments: { action: "teammates", changes: [{ bot_id: ada.id, skill_name: "research", on: true }] } }];
    expect((await api("PUT", "/api/config", { teammateSkills: "ask" })).teammateSkills).toBe("ask");
    const [asked] = await run(chief, "Turn on Ada's research skill.", [{ ...research[0], expectError: false }], "needs-user");
    expect(asked).toContain("confirmation card");
    expect(await enabled(ada, "research")).toBe(false);
    const card = ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((message) => message.card?.skillRequest).at(-1).card;
    expect(card).toMatchObject({ options: ["Apply", "Deny"], skillRequest: { teammates: [{ botId: ada.id, name: "research", action: "enable" }] } });
    await api("POST", `/api/threads/${chief.activeTaskId}/respond`, { requestId: card.requestId, behavior: "allow", reviewedSha256: card.skillRequest.sha256 });
    expect(await enabled(ada, "research")).toBe(true);
    expect((await api("PUT", "/api/config", { teammateSkills: "off" })).teammateSkills).toBe("off");
    const [off] = await run(chief, "Turn off Ada's research skill.", [{ ...research[0], arguments: { ...research[0]!.arguments, changes: [{ bot_id: ada.id, skill_name: "research", on: false }] }, expectError: true }]);
    expect(off).toContain("Changing other bots' skills is turned off on this server");
    expect(await enabled(ada, "research")).toBe(true);
    expect((await api("PUT", "/api/config", { teammateSkills: null })).teammateSkills).toBe("apply");
    expect(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))).not.toHaveProperty("teammateSkills");
  } finally {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
  }
}, 120_000);

it("switches approved Skills Library entries for teammates without altering global library defaults", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const plans: Record<string, { turns: unknown[] }> = {};
  const providerTurns = (): Array<{ botId: string; evidence: Array<{ step?: unknown; response: any }> }> => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const skillRow = async (bot: { id: string }, name: string) =>
    ((await api("GET", `/api/bots/${bot.id}/skills`)).skills as any[]).find((skill) => skill.name === name);
  const run = async (bot: { id: string; activeTaskId: string }, text: string, steps: unknown[], ends = "settled") => {
    const before = providerTurns().length;
    (plans[bot.id] ??= { turns: [] }).turns.push({ steps, reply: `Done: ${text}` });
    writeFileSync(planPath, JSON.stringify(plans));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text);
    await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(before + 1);
    expect((await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "25")).status).toBe(ends);
    return providerTurns().slice(before)[0]!.evidence.filter((entry) => entry.step).map((entry) => entry.response.result.content[0].text as string);
  };
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Runs ${name} safely.\n---\n\n# ${name}\n\nFollow the guide.\n`;
  try {
    const chief = (await cli("new-bot", "--name", "Clive", "--section", "Operations")).bot;
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    const ada = (await cli("new-bot", "--name", "Ada", "--section", "Operations")).bot;
    const bea = (await cli("new-bot", "--name", "Bea", "--section", "Operations")).bot;
    await api("PATCH", "/api/config", { features: { skillAuthoring: true, skillsLibrary: true } });

    await api("POST", "/api/skills-library", { text: skillMd("open-source-guide") });
    await api("PATCH", "/api/skills-library/open-source-guide", { enabled: true });
    await api("POST", "/api/skills-library", { text: skillMd("team-checklist") });
    await api("PATCH", "/api/skills-library/team-checklist", { enabled: true });
    await api("PATCH", "/api/skills-library/team-checklist", { everyBot: true });
    await api("POST", "/api/skills-library", { text: skillMd("unreviewed-skill") });

    const [applied] = await run(chief, "Give Ada open-source-guide and opt Bea out of team-checklist.", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [
        { bot_id: ada.id, skill_name: "open-source-guide", on: true },
        { bot_id: bea.id, skill_name: "team-checklist", on: false },
      ] }, expectError: false },
    ]);
    expect(applied).not.toContain("confirmation card");
    expect(await skillRow(ada, "open-source-guide")).toMatchObject({ enabled: true, origin: "library", via: "assigned" });
    expect(await skillRow(ada, "team-checklist")).toMatchObject({ enabled: true, origin: "library", via: "everyBot" });
    expect(await skillRow(bea, "team-checklist")).toBeUndefined();
    const libTeamChecklist = ((await api("GET", "/api/skills-library")).skills as any[]).find((s) => s.name === "team-checklist");
    expect(libTeamChecklist.everyBot).toBe(true);

    const [refusedUnreviewed] = await run(chief, "Give Ada unreviewed-skill.", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [{ bot_id: ada.id, skill_name: "unreviewed-skill", on: true }] }, expectError: true },
    ]);
    expect(refusedUnreviewed).toContain("disabled in the skills library");
    expect(await skillRow(ada, "unreviewed-skill")).toBeUndefined();

    const receipt = ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((m) => m.card?.skillRequest).at(-1).card;
    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: receipt.requestId })).toMatchObject({ ok: true, undone: true });
    expect(await skillRow(ada, "open-source-guide")).toBeUndefined();
    expect(await skillRow(bea, "team-checklist")).toMatchObject({ enabled: true, origin: "library", via: "everyBot" });

    expect((await api("PUT", "/api/config", { teammateSkills: "ask" })).teammateSkills).toBe("ask");
    const [asked] = await run(chief, "Give Ada open-source-guide.", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [{ bot_id: ada.id, skill_name: "open-source-guide", on: true }] }, expectError: false },
    ], "needs-user");
    expect(asked).toContain("confirmation card");
    expect(await skillRow(ada, "open-source-guide")).toBeUndefined();
    const card = ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((m) => m.card?.skillRequest).at(-1).card;
    await api("POST", `/api/threads/${chief.activeTaskId}/respond`, { requestId: card.requestId, behavior: "allow", reviewedSha256: card.skillRequest.sha256 });
    expect(await skillRow(ada, "open-source-guide")).toMatchObject({ enabled: true, origin: "library", via: "assigned" });
    await run(chief, "Take open-source-guide off Ada (deny).", [
      { tool: "skill_manage", arguments: { action: "teammates", changes: [{ bot_id: ada.id, skill_name: "open-source-guide", on: false }] }, expectError: false },
    ], "needs-user");
    const denyCard = ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((m) => m.card?.skillRequest).at(-1).card;
    await api("POST", `/api/threads/${chief.activeTaskId}/respond`, { requestId: denyCard.requestId, behavior: "deny" });
    expect(await skillRow(ada, "open-source-guide")).toMatchObject({ enabled: true, origin: "library", via: "assigned" });
  } finally {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
  }
}, 120_000);
