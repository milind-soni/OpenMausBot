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

it("lets a Chief switch approved library skills for teammates in its own department, and the person's choice wins", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const plans: Record<string, { turns: unknown[] }> = {};
  const providerTurns = (): Array<{ evidence: Array<{ step?: unknown; response: any }> }> => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.json() as any };
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const result = await call(method, path, body);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
    return result.body;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const has = async (bot: { id: string }, name: string) =>
    ((await api("GET", `/api/bots/${bot.id}/skills`)).skills as any[]).some((skill) => skill.name === name && skill.enabled);
  let chief: { id: string; activeTaskId: string };
  const ask = async (changes: unknown[], expectError: boolean) => {
    const before = providerTurns().length;
    (plans[chief.id] ??= { turns: [] }).turns.push({ steps: [{ tool: "skill_manage", arguments: { action: "teammates", changes }, expectError }], reply: "Done." });
    writeFileSync(planPath, JSON.stringify(plans));
    await cli("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Change my teammates' library skills.");
    await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(before + 1);
    expect((await cli("wait", "--bot", chief.id, "--task", chief.activeTaskId, "--timeout", "25")).status).toBe("settled");
    return providerTurns().slice(before)[0]!.evidence.filter((entry) => entry.step).map((entry) => entry.response.result.content[0].text as string)[0]!;
  };
  const receipts = async () => ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=50`)).messages as any[]).filter((message) => message.card?.skillRequest);
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Writes the ${name} the way this team does.\n---\n\n# ${name}\n\nFollow the team's steps.\n`;
  try {
    chief = (await cli("new-bot", "--name", "Clive", "--section", "Operations")).bot;
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    const ada = (await cli("new-bot", "--name", "Ada", "--section", "Operations")).bot;
    const zed = (await cli("new-bot", "--name", "Zed", "--section", "Sales")).bot;
    await api("PATCH", "/api/config", { features: { skillsLibrary: true } });
    for (const name of ["brief", "draft"]) await api("POST", "/api/skills-library", { text: skillMd(name) });
    await api("PATCH", "/api/skills-library/brief", { enabled: true });

    // On by default: the Chief turns an approved library skill on for a teammate, with a receipt naming it and the teammate.
    expect(await ask([{ bot_id: ada.id, skill_name: "brief", on: true }], false)).not.toContain("confirmation card");
    expect(await has(ada, "brief")).toBe(true);
    const [receipt] = await receipts();
    expect(receipt.from).toMatchObject({ botId: chief.id, name: "Clive" });
    expect(receipt.card).toMatchObject({ autoApplied: true, skillRequest: { teammates: [{ botId: ada.id, botName: "Ada", name: "brief", action: "enable" }] } });
    expect(receipt.card.skillRequest.preview).toContain("Ada");
    expect(receipt.card.skillRequest.preview).toContain("brief");
    // The person's Skills settings show it like any assignment, without making it one of theirs.
    const listing = await api("GET", `/api/bots/${ada.id}/skills`);
    expect(listing.skills.find((skill: any) => skill.name === "brief")).toMatchObject({ origin: "library", via: "assigned" });
    expect(listing.assignedSkills ?? []).not.toContain("brief");

    // Undo puts it back.
    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: receipt.card.requestId })).toMatchObject({ ok: true, undone: true });
    expect(await has(ada, "brief")).toBe(false);

    // A skill Ada has from her department: the Chief turns it off for her alone, and Undo gives it back.
    await api("PATCH", "/api/skills-library/brief", { departments: ["Operations"] });
    expect(await has(ada, "brief")).toBe(true);
    await ask([{ bot_id: ada.id, skill_name: "brief", on: false }], false);
    expect([await has(ada, "brief"), await has(chief, "brief")]).toEqual([false, true]);
    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: (await receipts()).at(-1)!.card.requestId })).toMatchObject({ ok: true, undone: true });
    expect(await has(ada, "brief")).toBe(true);
    await api("PATCH", "/api/skills-library/brief", { departments: [] });
    expect(await has(ada, "brief")).toBe(false);

    // Only its own department, only approved library skills: refused, nothing changed.
    expect(await ask([{ bot_id: zed.id, skill_name: "brief", on: true }], true)).toContain("Nothing was changed");
    expect(await has(zed, "brief")).toBe(false);
    expect(await ask([{ bot_id: ada.id, skill_name: "draft", on: true }], true)).toContain('no skill named "draft"');
    expect(await ask([{ bot_id: ada.id, skill_name: "made-up", on: true }], true)).toContain('no skill named "made-up"');
    expect(await has(ada, "draft")).toBe(false);

    // The person takes it off Ada after the Chief turned it on: theirs wins, Undo is stale, and the Chief can turn it back on under Apply.
    await ask([{ bot_id: ada.id, skill_name: "brief", on: true }], false);
    const latest = (await receipts()).at(-1)!.card;
    await api("DELETE", `/api/bots/${ada.id}/skills-library/brief`);
    expect(await has(ada, "brief")).toBe(false);
    expect((await call("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: latest.requestId })).status).toBe(409);
    expect(await ask([{ bot_id: ada.id, skill_name: "brief", on: true }], false)).not.toContain("confirmation card");
    expect(await has(ada, "brief")).toBe(true);
    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: (await receipts()).at(-1)!.card.requestId })).toMatchObject({ ok: true, undone: true });
    expect(await has(ada, "brief")).toBe(false);

    // The person assigns it: on, and the Chief can turn it off and back on without replacing the assignment.
    await api("PUT", `/api/bots/${ada.id}/skills-library`, { skills: ["brief"] });
    expect(await has(ada, "brief")).toBe(true);
    expect(await ask([{ bot_id: ada.id, skill_name: "brief", on: false }], false)).not.toContain("confirmation card");
    expect(await has(ada, "brief")).toBe(false);
    expect((await api("GET", `/api/bots/${ada.id}/skills`)).assignedSkills).toEqual(["brief"]);
    expect(await api("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: (await receipts()).at(-1)!.card.requestId })).toMatchObject({ ok: true, undone: true });
    expect(await has(ada, "brief")).toBe(true);

    // Assigning another skill sends the whole list and leaves the Chief's choice alone; adding this one back ends it.
    await ask([{ bot_id: ada.id, skill_name: "brief", on: false }], false);
    await api("PUT", `/api/bots/${ada.id}/skills-library`, { skills: ["brief", "draft"] });
    expect(await has(ada, "brief")).toBe(false);
    await api("PUT", `/api/bots/${ada.id}/skills-library`, { skills: ["brief", "draft"] });
    expect(await has(ada, "brief")).toBe(true);
    expect((await call("POST", `/api/threads/${chief.activeTaskId}/undo`, { requestId: (await receipts()).at(-1)!.card.requestId })).status, "Undo is stale").toBe(409);
  } finally {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
  }
}, 180_000);
