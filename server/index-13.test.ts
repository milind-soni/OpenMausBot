// Part 13 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { openSse } from "./testing/sse.ts";
import { BASE, api, connectorAuthConfigEdits, connectorLinkRequests, connectorSessionAuthConfigs, delayedJsonBody, drainSharedServer, fakeClaudeDump, fx, home, mintTestCapability, readJsonFileWhenReady, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("applies a teammate's triggers at once, with no open-card budget to run out of", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const teammate = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/trigger-requests`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, ...body }),
      });
      const routine = (name: string) => ({ name, instructions: `Run ${name}.`, schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" });
      for (let index = 0; index < 9; index += 1) {
        const teammates = await post({ action: "create", kind: "schedule", forBotId: teammate.id, routine: routine(`Teammate ${index}`) });
        expect(teammates.status).toBe(201);
        expect(await teammates.json()).toMatchObject({ state: "applied" });
      }
      expect((await api("GET", "/api/routines")).body.routines.filter((candidate: { botId: string }) => candidate.botId === teammate.id)).toHaveLength(9);
      const own = await post({ action: "create", kind: "schedule", routine: routine("Own brief") });
      expect(own.status).toBe(201);
      const applied = z.object({ state: z.literal("applied"), result: z.object({ resultId: z.string() }).passthrough() }).passthrough().parse(await own.json());
      const paused = await post({ action: "pause", triggerId: applied.result.resultId });
      expect(paused.status).toBe(201);
      expect(await paused.json()).toMatchObject({ state: "applied", appliedBy: "self" });
    } finally {
      const routines = (await api("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string }>;
      for (const routine of routines.filter((candidate) => candidate.botId === bot.id || candidate.botId === teammate.id)) await api("DELETE", `/api/routines/${routine.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${teammate.id}`);
    }
  });

  it("applies a bot's own profile change at once, records history, and undoes it from its receipt", async () => {
    const soulFileOf = (botId: string) => join(home, ".openmausbot", "bots", botId, "SOUL.md");
    const bot = (await api("POST", "/api/bots", { name: "Scout" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const proposal = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, changes: { name: "Kiwi", soul: "Be brief." }, reason: "you asked" }),
      });
      expect(proposal.status).toBe(201);
      const proposed = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("level") }).passthrough().parse(await proposal.json());
      const state = (await api("GET", "/api/bots")).body;
      const card = state.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposed.requestId);
      expect(card?.card).toMatchObject({ tool: "update_profile", answered: "allow", autoApplied: true, profileRequest: { botId: bot.id, targetBotId: bot.id, undo: { appliedRevision: expect.any(String) } } });
      const after = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      expect(after.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      const history = await api("GET", `/api/bots/${bot.id}/history`);
      expect(history.status).toBe(200);
      const fields = history.body.rows.map((r: any) => `${r.field}:${r.actor}:${r.via.split(":")[0]}`);
      expect(fields.slice(0, 2).sort()).toEqual(["name:bot:card", "soul:bot:card"]);

      const soulRowDefault = history.body.rows.find((r: any) => r.field === "soul");
      expect(soulRowDefault.before).toBeUndefined();
      expect(soulRowDefault.after).toBeUndefined();
      expect(soulRowDefault.summary).toMatch(/^soul: \d+ → \d+ bytes$/);

      const fullHistory = await api("GET", `/api/bots/${bot.id}/history?full=1`);
      const fullSoulRow = fullHistory.body.rows.find((r: any) => r.field === "soul");
      expect(fullSoulRow.before).toBe("");
      expect(fullSoulRow.after).toBe("Be brief.");

      const soulRow = history.body.rows.find((r: any) => r.field === "soul");
      const rolled = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: soulRow.id, expectedRevision: history.body.revision });
      expect(rolled.status).toBe(200);
      expect(rolled.body.bot.soul).toBe("");
      expect((await api("GET", `/api/bots/${bot.id}/history`)).body.rows[0]).toMatchObject({ field: "soul", via: "rollback", actor: "user" });
      const latestHistory = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: "missing", expectedRevision: latestHistory.revision })).status).toBe(400);

      const stale = await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: proposed.requestId });
      expect(stale).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).name).toBe("Kiwi");

      const againResponse = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, changes: { title: "Lead scout" }, reason: "you asked" }),
      });
      const again = z.object({ requestId: z.string(), state: z.literal("applied") }).passthrough().parse(await againResponse.json());
      expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: again.requestId })).body).toEqual({ ok: true, undone: true });
      expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: again.requestId })).body).toMatchObject({ alreadyUndone: true });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).title).toBe("");
      expect((await api("GET", `/api/bots/${bot.id}/history`)).body.rows[0]).toMatchObject({ field: "title", actor: "user", via: expect.stringMatching(/^undo:/) });

      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions.filter((d: any) => d.requestId === again.requestId).map((d: any) => `${d.decision}:${d.source}`).sort();
      }).toEqual(["auto-approved:level", "user-undone:user"]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("only lets a section's Chief of Staff change another bot's profile, which applies at Ask with an Undo", async () => {
    const a = (await api("POST", "/api/bots", { name: "Ari" })).body.bot;
    const b = (await api("POST", "/api/bots", { name: "Bo" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${a.id}`, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

      const token = await mintTestCapability(BASE, a.id, a.threadId);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      // There is no GET /api/bots/:id: read a bot's fields off the list.
      const botTitle = async (id: string) =>
        (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === id)?.title;

      const refused = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: a.id, fromThreadId: a.threadId, forBotId: b.id,
          changes: { title: "Should never land" }, reason: "testing the Chief rule",
        }),
      });
      expect(refused.status).toBe(403);
      expect(await botTitle(b.id)).toBe("");

      expect((await api("PATCH", `/api/bots/${a.id}`, { chiefOfStaff: true })).status).toBe(200);
      const propose = () => fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: a.id, fromThreadId: a.threadId, forBotId: b.id,
          changes: { title: "Lead scout" }, reason: "testing the Chief rule",
        }),
      });
      const appliedResponse = await propose();
      expect(appliedResponse.status).toBe(201);
      const applied = z.object({ requestId: z.string(), state: z.literal("applied"), appliedBy: z.literal("level") }).passthrough().parse(await appliedResponse.json());
      expect(await botTitle(b.id)).toBe("Lead scout");
      expect((await api("POST", `/api/threads/${a.threadId}/undo`, { requestId: applied.requestId })).body).toMatchObject({ ok: true, undone: true });
      expect(await botTitle(b.id)).toBe("");

      expect((await api("PATCH", `/api/bots/${a.id}`, { chiefOfStaff: false })).status).toBe(200);
      expect((await propose()).status).toBe(403);
      expect(await botTitle(b.id)).toBe("");
    } finally {
      await api("POST", `/api/bots/${a.id}/interrupt`);
      await api("DELETE", `/api/bots/${a.id}`);
      await api("DELETE", `/api/bots/${b.id}`);
    }
  });

  it("binds profile proposals to the capability's bot and thread and rechecks late bodies", async () => {
    const sender = (await api("POST", "/api/bots", { name: "Sender" })).body.bot;
    const victim = (await api("POST", "/api/bots", { name: "Victim" })).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      const token = await mintTestCapability(BASE, sender.id, sender.threadId);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const claimed = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST", headers,
        body: JSON.stringify({ fromBotId: victim.id, fromThreadId: victim.threadId, changes: { soul: "Forged" }, reason: "r" }),
      });
      expect(claimed.status).toBe(403);
      const otherTask = (await api("POST", `/api/bots/${sender.id}/tasks`, { title: "Other task" })).body.task;
      const wrongThread = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST", headers,
        body: JSON.stringify({ fromBotId: sender.id, fromThreadId: otherTask.threadId, changes: { title: "Forged" }, reason: "r" }),
      });
      expect(wrongThread.status).toBe(403);
      const currentToken = await mintTestCapability(BASE, sender.id, sender.threadId);
      held = await delayedJsonBody("POST", "/api/internal/profile-requests", {
        fromBotId: sender.id, fromThreadId: sender.threadId, changes: { title: "Too late" }, reason: "r",
      }, { authorization: `Bearer ${currentToken}` });
      await mintTestCapability(BASE, sender.id, sender.threadId);
      expect((await held.finish()).status).toBe(401);
      const fleet = (await api("GET", "/api/bots")).body.bots;
      for (const id of [sender.id, victim.id]) {
        expect(fleet.find((bot: any) => bot.id === id).messages.some((message: any) => message.card?.profileRequest)).toBe(false);
      }
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${sender.id}`);
      await api("DELETE", `/api/bots/${victim.id}`);
    }
  });

  it("stages learned skill references on the card and explains the SKILL.md size cap", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, source: "conversation", ...body }),
      });
      const skillMd = (extra = "") =>
        `---\nname: expense-rules\ndescription: Applies the expense rules.\n---\n\n# Expense rules\n\nFor edge cases, read references/edge-cases.md.\n${extra}`;
      const latestCard = async () => {
        const messages = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;
        return messages.filter((message: any) => message.card?.skillRequest?.name === "expense-rules").at(-1).card;
      };

      expect((await post({ action: "create", skill_md: skillMd() })).status).toBe(201);
      const tooBig = await post({ action: "update", skill_name: "expense-rules", skill_md: skillMd("- one more rule\n".repeat(20_000)) });
      expect(tooBig.status).toBe(422);
      expect(((await tooBig.json()) as { error: string }).error).toMatch(
        /at most 256KB; this SKILL\.md is \d+\.\dKB, the current version is 0\.\dKB\. .*files beside it/,
      );

      const moved = await post({
        action: "update",
        skill_name: "expense-rules",
        skill_md: skillMd("Rules moved out.\n"),
        references: [{ path: "references/edge-cases.md", content: "# Edge cases\n\n- one more rule\n" }],
      });
      expect(moved.status).toBe(201);
      expect(await moved.json()).toMatchObject({ state: "applied", action: "update" });
      const card = await latestCard();
      expect(card.skillRequest.references).toEqual([{ path: "references/edge-cases.md", content: "# Edge cases\n\n- one more rule\n" }]);
      expect(card.skillRequest.referencesSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(card.skillRequest.filesSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(card.subtitle).toContain("1 supporting file");
      const reference = join(home, ".openmausbot", "workspaces", bot.id, ".agents", "skills", "expense-rules", "references", "edge-cases.md");
      expect(readFileSync(reference, "utf8")).toContain("one more rule");

      // Undo puts back the version without references.
      expect(await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId: card.requestId }))
        .toMatchObject({ status: 200, body: { undone: true } });
      expect(existsSync(reference)).toBe(false);

      expect((await post({ action: "update", skill_name: "expense-rules", skill_md: skillMd("x\n"), references: "nope" })).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses a skill_manage import it cannot fetch with the reason, and stages nothing", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = async (body: Record<string, unknown>) => {
        const response = await fetch(`${BASE}/api/internal/skills/stage`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "import", ...body }),
        });
        return { status: response.status, error: ((await response.json()) as { error: string }).error };
      };
      expect(await post({})).toEqual({ status: 422, error: expect.stringContaining("skill_manage import needs source") });
      expect(await post({ source: "not a link" })).toEqual({ status: 422, error: expect.stringMatching(/^Could not import a skill from not a link: /) });
      expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills).toEqual([]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("applies a learned skill batch through the real internal route without duplicating installed skills", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const skills = ["batch-route-one", "batch-route-two", "batch-route-three"].map((name) => ({
        action: "create", source: "conversation",
        skill_md: `---\nname: ${name}\ndescription: Tests ${name}.\n---\n\n# ${name}\n\nUse the reviewed ${name} steps.\n`,
      }));
      const post = () => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "batch", skills }),
      });
      const response = await post();
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ state: "applied", results: [
        { name: "batch-route-one", status: "applied" },
        { name: "batch-route-two", status: "applied" },
        { name: "batch-route-three", status: "applied" },
      ] });
      const installed = (await api("GET", `/api/bots/${bot.id}/skills`)).body.skills;
      expect(installed
        .filter((skill: { name: string }) => skill.name.startsWith("batch-route-"))
        .map((skill: { name: string; enabled: boolean }) => ({ name: skill.name, enabled: skill.enabled }))
        .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)))
        .toEqual([
          { name: "batch-route-one", enabled: true },
          { name: "batch-route-three", enabled: true },
          { name: "batch-route-two", enabled: true },
        ]);
      for (const item of skills) {
        const name = /name: ([^\n]+)/.exec(item.skill_md)![1]!;
        expect((await api("GET", `/api/bots/${bot.id}/skills/${name}`)).body.text).toBe(item.skill_md);
      }
      expect((await post()).status).toBe(422);
      expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills.filter((skill: { name: string }) => skill.name.startsWith("batch-route-"))).toHaveLength(3);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("turns a bot's own skill on, off or deletes it at once, with a receipt the person can undo", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const post = (body: Record<string, unknown>) => fetch(`${BASE}/api/internal/skills/stage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, ...body }),
      });
      const latestCard = async (action: string) => {
        const messages = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;
        return messages.filter((message: any) => message.card?.skillRequest?.name === "switch-me" && message.card.skillRequest.action === action).at(-1).card;
      };
      const skill = async () => (await api("GET", `/api/bots/${bot.id}/skills`)).body.skills.find((entry: { name: string }) => entry.name === "switch-me");
      const skillText = async () => (await api("GET", `/api/bots/${bot.id}/skills/switch-me`)).body.text;
      const undo = (requestId: string) => api("POST", `/api/threads/${bot.threadId}/undo`, { requestId });
      const skillMd = "---\nname: switch-me\ndescription: Keeps notes.\n---\n\n# Switch me\n";
      const create = async () => expect((await post({ action: "create", source: "conversation", skill_md: skillMd })).status).toBe(201);
      const change = async (action: string, title: string) => {
        const response = await post({ action, skill_name: "switch-me" });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ state: "applied", name: "switch-me", action });
        const receipt = await latestCard(action);
        expect(receipt).toMatchObject({ answered: "allow", autoApplied: true, options: [], title });
        return receipt;
      };

      await create();
      expect(await skill()).toMatchObject({ enabled: true });

      const off = await change("disable", "Skill \"switch-me\" turned off");
      expect(await skill()).toMatchObject({ enabled: false });
      expect((await post({ action: "disable", skill_name: "switch-me" })).status).toBe(422);
      expect((await undo(off.requestId)).status).toBe(200);
      expect(await skill()).toMatchObject({ enabled: true });
      expect(await latestCard("disable")).toMatchObject({ undone: true });

      const offAgain = await change("disable", "Skill \"switch-me\" turned off");
      const on = await change("enable", "Skill \"switch-me\" turned on");
      expect(await skill()).toMatchObject({ enabled: true });
      expect((await undo(offAgain.requestId)).status, "the skill is on again since, so turning it back on is stale").toBe(409);
      expect((await undo(on.requestId)).status).toBe(200);
      expect(await skill()).toMatchObject({ enabled: false });

      const gone = await change("delete", "Skill \"switch-me\" deleted");
      expect(await skill()).toBeUndefined();
      expect(gone.skillRequest.previous).toMatchObject({ preview: skillMd, enabled: false });
      expect((await undo(gone.requestId)).status).toBe(200);
      expect(await skill(), "a skill that was off comes back off").toMatchObject({ enabled: false });
      expect(await skillText()).toBe(skillMd);

      expect((await post({ action: "enable", skill_name: "switch-me" })).status).toBe(201);
      const goneAgain = await change("delete", "Skill \"switch-me\" deleted");
      await create();
      expect((await undo(goneAgain.requestId)).status, "a skill of that name exists again").toBe(409);

      const missing = await post({ action: "enable", skill_name: "not-there" });
      expect(missing.status).toBe(422);
      expect(((await missing.json()) as { error: string }).error).toContain("no skill named");
      expect((await post({ action: "delete" })).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 60_000);

  it("applies a bot's own learned skill at once and undoes it from its receipt", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        approvalMode: "ask",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "prepare a skill" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const stage = async (
        name: string,
        extraInstructions = "",
        action: "create" | "update" = "create",
        description = `Use ${name} safely.`,
      ) => {
        const response = await fetch(`${BASE}/api/internal/skills/stage`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            fromBotId: bot.id,
            fromThreadId: bot.threadId,
            action,
            skill_name: action === "update" ? name : undefined,
            source: "conversation",
            gist: description,
            skill_md: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo the reviewed thing.\n${extraInstructions}`,
          }),
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ state: "applied", name, action });
        const state = (await api("GET", "/api/bots")).body;
        const cards = state.bots
          .find((candidate: { id: string }) => candidate.id === bot.id)
          ?.messages.filter((message: { card?: { skillRequest?: { name?: string; action?: string } } }) =>
            message.card?.skillRequest?.name === name && message.card.skillRequest.action === action,
          );
        const card = cards?.[cards.length - 1]?.card;
        expect(card).toMatchObject({ answered: "allow", autoApplied: true, options: [] });
        expect(card?.title).toBe(action === "create" ? `Skill "${name}" enabled` : `Skill "${name}" updated`);
        expect(card?.skillRequest?.preview).toContain(`# ${name}`);
        expect(createHash("sha256").update(card.skillRequest.preview).digest("hex"))
          .toBe(card.skillRequest.sha256);
        return card as {
          requestId: string;
          skillRequest: { action: "create" | "update"; preview: string; sha256: string; previous?: { preview: string } };
        };
      };
      const undo = (requestId: string, threadId = bot.threadId) => api("POST", `/api/threads/${threadId}/undo`, { requestId });
      const skillText = async (name: string) => (await api("GET", `/api/bots/${bot.id}/skills/${name}`)).body.text;

      const stagedSecret = `Bearer ${"a".repeat(24)}`;
      const first = await stage("reviewed-skill-one", `Use ${stagedSecret} when calling the API.\n`);
      expect(first.skillRequest.preview).not.toContain(stagedSecret);
      expect(first.skillRequest.preview).toContain("redacted");
      expect(await skillText("reviewed-skill-one")).toBe(first.skillRequest.preview);
      expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: first.requestId, behavior: "deny" })).body)
        .toMatchObject({ outcome: "allowed-once", alreadySettled: true });

      const updated = await stage("reviewed-skill-one", "Use only the newly reviewed workflow.\n", "update", "Uses the revised reviewed workflow.");
      expect(updated.skillRequest.previous?.preview).toBe(first.skillRequest.preview);
      expect(await skillText("reviewed-skill-one")).toBe(updated.skillRequest.preview);
      expect(await undo(first.requestId)).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect(await undo(updated.requestId)).toMatchObject({ status: 200, body: { ok: true, undone: true } });
      expect(await skillText("reviewed-skill-one")).toBe(first.skillRequest.preview);
      expect(await undo(updated.requestId)).toMatchObject({ status: 200, body: { alreadyUndone: true } });

      const edited = await stage("reviewed-skill-one", "This version is edited by hand next.\n", "update", "A version edited by hand.");
      const skillPath = join(home, ".openmausbot", "workspaces", bot.id, ".agents", "skills", "reviewed-skill-one", "SKILL.md");
      const handEdit = edited.skillRequest.preview.replace("edited by hand next", "changed by hand");
      writeFileSync(skillPath, handEdit);
      expect(await undo(edited.requestId)).toMatchObject({ status: 409, body: { code: "changed-since" } });
      expect(readFileSync(skillPath, "utf8")).toBe(handEdit);

      const second = await stage("reviewed-skill-two");
      expect(await undo(second.requestId)).toMatchObject({ status: 200, body: { undone: true } });
      expect((await api("GET", `/api/bots/${bot.id}/skills/reviewed-skill-two`)).status).toBe(404);
      await expect.poll(async () => {
        const decisions = (await api("GET", "/api/decisions")).body.decisions;
        return decisions.filter((d: any) => d.requestId === second.requestId).map((d: any) => `${d.decision}:${d.source}`).sort();
      }).toEqual(["auto-approved:level", "user-undone:user"]);

      const nextToken = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const listing = await fetch(
        `${BASE}/api/internal/skills?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: { authorization: `Bearer ${nextToken}` } },
      );
      expect(listing.status).toBe(200);
      const inventory = await listing.json() as {
        skills: Array<{ name: string; enabled: boolean }>;
        staged: Array<{ name: string }>;
      };
      expect(inventory.skills.map((skill) => skill.name)).toEqual(["reviewed-skill-one"]);
      expect(inventory.staged).toEqual([]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects oversized Boat console commands instead of executing a truncated prefix", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const response = await api("POST", `/api/bots/${bot.id}/computer/exec`, {
      command: "x".repeat(4001),
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("maximum 4000 characters");
  });

  it("validates the non-secret VPS alias and keeps old bots on Boat by default", async () => {
    const before = await api("GET", "/api/bots");
    const bot = before.body.bots[0];
    expect(bot.cloudBackend).toBeUndefined();

    const bad = await api("PUT", "/api/config", { vps: { sshAlias: "prod; reboot" } });
    expect(bad.status).toBe(400);

    const saved = await api("PUT", "/api/config", { vps: { sshAlias: "production-vps" } });
    expect(saved.status).toBe(200);
    expect(saved.body.vps).toEqual({ configured: true, sshAlias: "production-vps", servers: [], memoryGb: 4, cpus: 2 });
    expect(JSON.stringify(saved.body)).not.toContain("privateKey");

    // Named servers are their own list: saving it leaves the default server alone.
    const named = await api("PUT", "/api/config", { vpsServers: [{ name: "Home lab", sshAlias: "home-lab" }] });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(named.body.vps).toEqual({ configured: true, sshAlias: "production-vps", servers: [{ name: "Home lab", sshAlias: "home-lab" }], memoryGb: 4, cpus: 2 });
    expect((await api("PUT", "/api/config", { vpsServers: [{ name: "Bad", sshAlias: "prod; reboot" }] })).status).toBe(400);

    const patched = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "vps" });
    expect(patched.status).toBe(200);
    expect(patched.body.bot.cloudBackend).toBe("vps");
    const autoStart = await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: true });
    expect(autoStart.status).toBe(200);
    expect(autoStart.body.bot.autoStartVps).toBe(true);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: "yes" })).status).toBe(400);
    const invalid = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "daytona" });
    expect(invalid.status).toBe(400);

    // A bot can be pointed at its own server; with none of its containers anywhere, the empty scan lets it move.
    const perBot = await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "alpha-vps" });
    expect(perBot.status, JSON.stringify(perBot.body)).toBe(200);
    expect(perBot.body.bot.vpsAlias).toBe("alpha-vps");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "prod; reboot" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "bad alias" })).status).toBe(400);

    // A member's session learns a bot's own server as it learns the default one: configured, never the name.
    const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }),
    });
    const memberToken = ((await paired.json()) as any).token as string;
    const asMember = async (method: string, path: string, payload?: unknown) => {
      const res = await fetch(`${BASE}${path}`, {
        method, headers: { authorization: `Bearer ${memberToken}`, ...(payload ? { "content-type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return { status: res.status, body: await res.json() as any };
    };
    const memberStream = await openSse(`${BASE}/api/events`, { authorization: `Bearer ${memberToken}` });
    const ownerStream = await openSse(`${BASE}/api/events`);
    try {
      expect((await asMember("GET", "/api/config")).body.vps).toEqual({ configured: true, sshAlias: "", servers: [], memoryGb: 4, cpus: 2 });
      const listed = (await asMember("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id);
      expect(listed).toMatchObject({ id: bot.id, cloudBackend: "vps" });
      expect(listed).not.toHaveProperty("vpsAlias");
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id).vpsAlias).toBe("alpha-vps");
      const display = await asMember("PATCH", `/api/bots/${bot.id}`, { pinned: true });
      expect(display.status, JSON.stringify(display.body)).toBe(200);
      expect(display.body.bot).not.toHaveProperty("vpsAlias");
      expect((await asMember("PATCH", `/api/bots/${bot.id}`, { vpsAlias: "member-vps" })).status).toBe(403);
      // The live frame for that same change: the owner's carries the alias, the member's does not.
      const ownerFrame = await ownerStream.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.pinned === true);
      expect(ownerFrame.bot.vpsAlias).toBe("alpha-vps");
      const memberFrame = await memberStream.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.pinned === true);
      expect(memberFrame.bot.cloudBackend).toBe("vps");
      expect(memberFrame.bot).not.toHaveProperty("vpsAlias");
      expect(JSON.stringify(memberStream.frames)).not.toContain("alpha-vps");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { pinned: false })).status).toBe(200);
    } finally {
      memberStream.close();
      ownerStream.close();
    }
    // Clearing the field falls back to the default server.
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { vpsAlias: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.bot.vpsAlias).toBeUndefined();
    expect((await api("PATCH", "/api/config", { vps: { sshAlias: "" } })).status).toBe(200);
    const emptied = await api("PUT", "/api/config", { vpsServers: [] });
    expect(emptied.body.vps.servers).toEqual([]);
  });

  it("validates a Composio project key, creates a Session, and keeps externally stored secrets off disk", async () => {
    const oldKey = await api("PUT", "/api/config", { composio: { apiKey: "old_key" } });
    expect(oldKey.status).toBe(400);
    expect(oldKey.body.error).toMatch(/start with ak_/i);

    const rejected = await api("PUT", "/api/config", { composio: { apiKey: "ak_wrong" } });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toMatch(/invalid project key/i);

    const saved = await api("PUT", "/api/config?secretStorage=external", {
      composio: { apiKey: "ak_good" },
      opencodeGo: { apiKey: "opencode-external" },
      profile: { name: "External Store" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.composio).toEqual({ configured: true, mode: "self-hosted" });
    expect(saved.body.opencodeGo).toEqual({ configured: true, last4: "rnal", providerKeys: [] });
    expect(saved.body.profile).toEqual({ name: "External Store", email: "", aboutMe: "" });
    expect(JSON.stringify(saved.body)).not.toContain("ak_good");

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.composio).toMatchObject({ apiKey: "", sessionId: "trs_config_test" });
    expect(disk.opencodeGo).toEqual({ apiKey: "" });
    expect(disk.profile).toEqual({ name: "External Store" });
    expect(JSON.stringify(disk)).not.toContain("ak_good");
    expect(JSON.stringify(disk)).not.toContain("opencode-external");

    expect((await api("PUT", "/api/config", { profile: { name: "Grace" } })).status).toBe(200);
    expect((await api("GET", "/api/config")).body.composio).toEqual({ configured: true, mode: "self-hosted" });

    const kiwi = (await api("POST", "/api/bots", { name: "Kiwi" })).body.bot;
    try {
      const overview = await api("GET", `/api/bots/${kiwi.id}/overview`);
      expect(overview.status).toBe(200);
      const claimsApps = overview.body.reaches.some((line: string) => line.startsWith("Can use"));
      const deniesApps = overview.body.wont.includes("Has no connected apps.");
      expect(claimsApps && deniesApps).toBe(false);
    } finally {
      await api("DELETE", `/api/bots/${kiwi.id}`);
    }
  });

  it("answers a bot's search of the catalog, and suggests what it looked for first, through the real routes", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const found = await fetch(`${BASE}/api/internal/connectors/find`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, query: "something for spreadsheets" }),
      });
      expect(found.status).toBe(200);
      expect(((await found.json()) as { text: string }).text).toContain("- googlesheets: Google Sheets (not connected).");
      const suggested = await api("GET", `/api/connectors/suggestions?botId=${bot.id}&for=notion&limit=3`);
      expect(suggested.status).toBe(200);
      expect(suggested.body.cards.map((card: { slug: string }) => card.slug)).toEqual(["googlesheets", "slack", "googledrive"]);
      expect(suggested.body.pick).toBe("needs-key");
      expect((await api("POST", "/api/connectors/suggestions/pick")).body.pick).toBe("needs-key");
    } finally {
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps connecting an app from its card an admin's, though members reach the card's authorize for MCP sign-ins", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const requested = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "member-authorize-fixture", items: [{ slug: "gmail" }] }),
      });
      const [cardId] = ((await requested.json()) as { messageIds: string[] }).messageIds;
      const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
      const paired = await fetch(`${BASE}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }) });
      const memberToken = ((await paired.json()) as { token: string }).token;
      const cardNow = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[]).find((message) => message.id === cardId).connector;
      const untouched = await cardNow();
      const before = connectorLinkRequests.length;
      const asMember = await fetch(`${BASE}/api/bots/${bot.id}/connector-cards/${cardId}/authorize`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` }, body: JSON.stringify({ threadId: bot.threadId }),
      });
      expect({ status: asMember.status, body: await asMember.json() }).toEqual({
        status: 403,
        body: { error: "forbidden: this session lacks the admin scope", errorKey: "serverError.auth.lacksScope", errorParams: { scope: "admin" } },
      });
      expect(connectorLinkRequests).toHaveLength(before);
      expect(await cardNow()).toEqual(untouched);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps second-account cards separate and waits for the requested alias, not an existing account", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [{ id: "ca_personal", alias: "personal", status: "ACTIVE", toolkit: { slug: "gmail" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const create = async (items: unknown[], resumeKey = "alias-fixture-123") => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey, items }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      expect((await create([{ slug: "gmail", alias: "x".repeat(65) }])).status).toBe(400);
      const requested = await create([
        { slug: "gmail", alias: "work" }, { slug: "gmail", alias: "other" }, { slug: "gmail", alias: "WORK" },
      ]);
      expect(requested.status).toBe(200);
      const [work, other, duplicate] = requested.body.messageIds;
      expect(work).toBe(duplicate);
      expect(other).not.toBe(work);
      // Older phones draw an unknown kind by its text, so each card carries a plain line.
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const workCard = stored.find((message) => message.id === work);
      expect(workCard).toMatchObject({ kind: "connector", connector: { alias: "work", status: "required" } });
      expect(workCard.text).toBe(`Connect ${workCard.connector.label} as “work” to continue.`);
      expect((await create([{ slug: "gmail", alias: "work" }])).body.messageIds).toEqual([work]);
      const card = (id: string, action: string) => `/api/bots/${bot.id}/connector-cards/${id}/${action}`;
      expect((await api("POST", card(work, "authorize"), { threadId: bot.threadId })).body.url).toBe("https://connect.composio.dev/fixture-only");
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "gmail", alias: "work" });
      const poll = () => api("GET", `${card(work, "status")}?threadId=${bot.threadId}`);
      expect((await poll()).body.connected).toBe(false);
      expect((await api("POST", card(work, "resume"), { threadId: bot.threadId })).status).toBe(409);
      const pending = { id: "ca_work", alias: "Work", status: "INITIATED", toolkit: { slug: "gmail" } };
      fx.connectorAccounts.push(pending);
      expect((await poll()).body).toMatchObject({ connected: false, pending: true });
      pending.status = "FAILED";
      expect((await poll()).body).toMatchObject({ connected: false, status: "FAILED" });
      pending.status = "ACTIVE";
      expect((await poll()).body.connected).toBe(true);
      expect((await api("POST", card(work, "resume"), { threadId: bot.threadId })).status).toBe(409);
      expect((await api("GET", `${card(other, "status")}?threadId=${bot.threadId}`)).body.connected).toBe(false);
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells the bot an app it asked to connect without an alias already has an account, and how to add another", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [{ id: "ca_personal", alias: "personal", status: "ACTIVE", toolkit: { slug: "gmail" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const request = async (items: unknown[], resumeKey: string) => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey, items }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const plain = await request([{ slug: "gmail" }, { slug: "slack" }], "connected-note-plain");
      expect(plain.status).toBe(200);
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const gmailCard = stored.find((message) => message.id === plain.body.messageIds[0]);
      expect(gmailCard.connector.status).toBe("connected");
      expect(plain.body.connectedNote).toBe(
        `${gmailCard.connector.label} is already connected (it has an account, or needs no sign-in), so its card shows it connected and no new account was added. `
        + `To add another ${gmailCard.connector.label} account, call COMPOSIO_MANAGE_CONNECTIONS again with toolkits: [{"name": "gmail", "alias": "<a short name for the new account>"}].`,
      );
      expect(plain.body.nothingToSignIn).toBeUndefined();
      expect(gmailCard.connector.resumed).toBeUndefined();
      const only = await request([{ slug: "gmail" }], "connected-note-only");
      expect(only.status).toBe(200);
      expect(only.body.nothingToSignIn).toBe(true);
      const onlyCard = ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[]).find((message) => message.id === only.body.messageIds[0]);
      expect(onlyCard.connector).toMatchObject({ status: "connected", resumed: true });
      const withAlias = await request([{ slug: "gmail", alias: "work" }], "connected-note-alias");
      expect(withAlias.status).toBe(200);
      expect(withAlias.body.connectedNote).toBeUndefined();
      expect(withAlias.body.nothingToSignIn).toBeUndefined();
      const fresh = await request([{ slug: "notion" }], "connected-note-fresh");
      expect(fresh.status).toBe(200);
      expect(fresh.body.connectedNote).toBeUndefined();
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("checks a bot's auth_config_id in the person's Composio project before its card shows, and connects with it", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAuthConfigs = [{ id: "ac_xero_e2e", status: "ENABLED", is_composio_managed: false, toolkit: { slug: "xero" } }];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const request = async (authConfigId: string) => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "auth-config-fixture", items: [{ slug: "xero", authConfigId }] }),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const cards = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[])
        .filter((message) => message.kind === "connector");
      const missing = await request("ac_missing_e2e");
      expect(missing).toMatchObject({ status: 400, body: { error: expect.stringMatching(/has no auth config ac_missing_e2e/) } });
      expect(await cards()).toEqual([]);

      const requested = await request("ac_xero_e2e");
      expect(requested.status).toBe(200);
      expect(requested.body.authConfigNote).toBe("xero connects with the person's own Composio auth config ac_xero_e2e, the one asked for.");
      expect(connectorAuthConfigEdits).toEqual([{ id: "ac_xero_e2e", body: { type: "custom", is_enabled_for_tool_router: true } }]);
      const authorized = await api("POST", `/api/bots/${bot.id}/connector-cards/${requested.body.messageIds[0]}/authorize`, { threadId: bot.threadId });
      expect(authorized.status).toBe(200);
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "xero" });
      expect(connectorSessionAuthConfigs).toContainEqual({ xero: "ac_xero_e2e" });
    } finally {
      fx.connectorAuthConfigs = [];
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("retries abandoned connector OAuth through Settings and in-chat cards without replacing an active account", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [
      { id: "ca_abandoned", alias: "original", status: "INITIALIZING", toolkit: { slug: "slack" } },
      { id: "ca_expired", alias: "expired", status: "EXPIRED", toolkit: { slug: "slack" } },
    ];
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const response = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, resumeKey: "retry-oauth-fixture", items: [{ slug: "slack" }] }),
      });
      expect(response.status).toBe(200);
      const { messageIds } = await response.json() as { messageIds: string[] };
      const stored = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
      const slackCard = stored.find((message) => message.id === messageIds[0]);
      expect(slackCard.text).toBe(`Connect ${slackCard.connector.label} to continue.`);
      const card = `/api/bots/${bot.id}/connector-cards/${messageIds[0]}/authorize`;
      const paths = ["/api/connectors/slack/authorize", card, card];
      const before = connectorLinkRequests.length;
      for (const path of paths) {
        const linked = await api("POST", path, { threadId: bot.threadId });
        expect(linked.status).toBe(200);
        expect(linked.body.url).toBe("https://connect.composio.dev/fixture-only");
      }
      const requests = connectorLinkRequests.slice(before);
      expect(requests).toHaveLength(3);
      for (const request of requests) expect(request).toEqual({ toolkit: "slack", alias: expect.stringMatching(/^omb-retry-[0-9a-f-]{36}$/) });
      expect(new Set(requests.map((request) => request.alias)).size).toBe(3);
      expect(fx.connectorAccounts.map((account) => account.alias)).toEqual(["original", "expired"]);

      fx.connectorAccounts.push({ id: "ca_active", alias: "work", status: "ACTIVE", toolkit: { slug: "slack" } });
      for (const path of paths.slice(0, 2)) {
        const refused = await api("POST", path, { threadId: bot.threadId });
        expect(refused.status).toBe(400);
        expect(refused.body.error).toMatch(/add an account alias/i);
      }
      expect(connectorLinkRequests).toHaveLength(before + 3);
      expect((await api("POST", card, { threadId: "wrong-thread" })).status).toBe(404);
      expect(connectorLinkRequests).toHaveLength(before + 3);
      const labelled = await api("POST", card, { threadId: bot.threadId, alias: " personal " });
      expect(labelled.status).toBe(200);
      expect(connectorLinkRequests.at(-1)).toEqual({ toolkit: "slack", alias: "personal" });
      const relabelled = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.find((message: any) => message.id === messageIds[0]);
      expect(relabelled.connector).toMatchObject({ alias: "personal", status: "authorizing" });
      expect((await api("POST", card, { threadId: bot.threadId, alias: "x".repeat(65) })).status).toBe(400);
    } finally {
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("does not relay a slow connector request after Connected Apps is disabled", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      held = await delayedJsonBody(
        "POST",
        "/api/internal/connectors/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { authorization: `Bearer ${token}` },
      );

      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status).toBe(200);
      const rejected = await held.finish();
      expect(rejected.status).toBe(403);
      expect(rejected.body.error).toMatch(/connected apps are not enabled/i);
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });


  it("explains a missing Google permission instead of passing the bare 403 to the bot", async () => {
    // GMAIL_CREATE_FILTER needs gmail.settings.basic, which the default Composio Gmail connection never asks for.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "GMAIL_CREATE_FILTER", arguments: {} } }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
      const texts = body.result.content.map((item) => item.text);
      expect(texts[0]).toContain("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
      expect(body.result.isError).toBe(true);
      const hint = texts.slice(1).join("\n");
      expect(hint).toContain("https://www.googleapis.com/auth/gmail.settings.basic");
      expect(hint).toContain("Reconnecting");
      expect(hint).toContain("Do not retry");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});
