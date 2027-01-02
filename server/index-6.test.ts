// Part 6 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { createTeamManifest } from "./team-manifest.ts";
import { BASE, FAKE_CLAUDE_CLI, ROOT, SERVER_DIR, api, drainSharedServer, expectStoppedTestServerCleanly, fakeClaudeDump, mintTestCapability, readJsonFileWhenReady, releaseTurn, useIndexServer, waitForIsolatedServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("refuses paired model changes while the bot is working but saves a reasoning level", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    const selection = { instanceId: claude.instanceId, model: claude.models.default };
    const bot = (await api("POST", "/api/bots", {
      modelSelection: selection,
      requireAvailableModel: true,
    })).body.bot;
    try {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep running" })).status).toBe(202);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return current?.busy;
      }).toBe(true);

      const otherModel = claude.models.options.find((option: { id: string }) => option.id !== selection.model).id;
      const blocked = await api("PATCH", `/api/bots/${bot.id}/model`, { ...selection, model: otherModel });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/working.*stop it before changing models/i);
      const unchanged = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(unchanged.modelSelection).toEqual(selection);

      // The reasoning level is read when each turn starts, so it can change while the bot works.
      const effort = await api("PATCH", `/api/bots/${bot.id}/model`, { ...selection, effort: "high" });
      expect(effort.status).toBe(200);
      const saved = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(saved.modelSelection).toEqual({ ...selection, effort: "high" });
      expect(saved.busy).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return current?.busy;
      }, { timeout: 5_000 }).toBe(false);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("carries a Full bot's access across engines silently, and keeps Custom bots on Codex", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-trusted-mode-model-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedPort = await freePortBlock([0, 1]);
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Trusted mode model test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        codex: { driver: "codex", displayName: "Fixture Codex", config: { cli: join(isolatedHome, "missing-codex") } },
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
    }));
    const trustedBots = (["full", "custom"] as const).map((approvalMode, index) => ({
      id: `${approvalMode}-model-guard`,
      threadId: `${approvalMode}-model-thread`,
      name: `${approvalMode} model guard`,
      title: "",
      description: "",
      notifications: true,
      color: "blue",
      unread: false,
      modelSelection: { instanceId: "codex", model: "fixture-codex-model" },
      resumeCursors: {},
      createdAt: index + 1,
      approvalMode,
      autoApprove: false,
    }));
    // A third Full bot changes engine by itself: its access must ride along.
    const carrier = { ...trustedBots[0], id: "full-carry", threadId: "full-carry-thread", name: "full carrier", createdAt: 3 };
    // An Ask bot with one conversation still on Custom.
    const customThread = { ...trustedBots[0], id: "custom-thread", threadId: "custom-thread-main", name: "custom thread", createdAt: 4,
      approvalMode: "ask", tasks: [
        { threadId: "custom-thread-main", title: "Main", createdAt: 4, resumeCursors: {} },
        { threadId: "custom-thread-own", title: "Own Custom", createdAt: 5, resumeCursors: {}, approvalMode: "custom", autoApprove: false },
      ] };
    writeFileSync(join(isolatedData, "bots.json"), JSON.stringify([...trustedBots, carrier, customThread]));

    let isolatedStderr = "";
    const isolatedChild = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        OMB_PORT: String(isolatedPort),
        OMB_WEBHOOK_PORT: String(isolatedPort + 1),
        OMB_STATIC_DIR: isolatedStatic,
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_DUMP: join(isolatedHome, "fake-claude-dump.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{
      status: number;
      body: any;
    }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };

    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      const instances = (await isolatedApi("GET", "/api/instances")).body.instances;
      const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
      const targetSelection = { instanceId: claude.instanceId, model: claude.models.default };

      const carried = await isolatedApi("PATCH", `/api/bots/${carrier.id}/model`, targetSelection);
      expect(carried.status, JSON.stringify(carried.body)).toBe(200);
      const afterCarry = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === carrier.id,
      );
      expect(afterCarry).toMatchObject({ approvalMode: "full", modelSelection: targetSelection });
      const carriedThread = afterCarry.tasks.find((task: { threadId: string }) => task.threadId === carrier.threadId);
      expect(carriedThread.modelSelection).toEqual(targetSelection);
      expect(carriedThread.approvalMode ?? afterCarry.approvalMode).toBe("full");

      for (const seeded of trustedBots.filter((candidate) => candidate.approvalMode === "custom")) {
        const rejected = await isolatedApi("PATCH", `/api/bots/${seeded.id}/model`, targetSelection);
        expect(rejected.status, seeded.approvalMode).toBe(400);
        expect(rejected.body.error).toMatch(/requires choosing Ask first/i);
        const scoped = await isolatedApi("PATCH", `/api/bots/${seeded.id}/tasks/${seeded.threadId}`, {
          modelSelection: targetSelection, updateBotDefault: true, approvalMode: "ask",
        });
        expect(scoped.status, seeded.approvalMode).toBe(403);
        expect(scoped.body.error).toMatch(/Custom approval|resetApprovalToAsk/i);
        const unchanged = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === seeded.id,
        );
        expect(unchanged).toMatchObject({
          approvalMode: seeded.approvalMode,
          modelSelection: seeded.modelSelection,
        });
        expect(unchanged.tasks.find((task: { threadId: string }) => task.threadId === seeded.threadId).modelSelection).toEqual(seeded.modelSelection);
      }

      const full = trustedBots.find(candidate => candidate.approvalMode === "full")!;
      const sibling = (await isolatedApi("POST", `/api/bots/${full.id}/tasks`, { title: "Follows the bot" })).body.task;
      for (const body of [
        { resetApprovalToAsk: true },
        { modelSelection: targetSelection, resetApprovalToAsk: "yes" },
        { modelSelection: targetSelection, resetApprovalToAsk: true, approvalMode: "auto" },
        { modelSelection: targetSelection, resetApprovalToAsk: true, updateBotDefault: "yes" },
        { modelSelection: { ...targetSelection, effort: "turbo" }, resetApprovalToAsk: true },
      ]) {
        expect((await isolatedApi("PATCH", `/api/bots/${full.id}/tasks/${full.threadId}`, body)).status).toBe(400);
      }
      const sameProvider = await isolatedApi("PATCH", `/api/bots/${full.id}/tasks/${full.threadId}`, {
        modelSelection: { ...full.modelSelection, model: "another-model" },
      });
      expect(sameProvider.status).toBe(200);
      expect(sameProvider.body.task.approvalMode ?? sameProvider.body.bot.approvalMode).toBe("full");
      const switched = await isolatedApi("PATCH", `/api/bots/${full.id}/tasks/${full.threadId}`, {
        modelSelection: targetSelection, updateBotDefault: true, resetApprovalToAsk: true,
      });
      expect(switched.status).toBe(200);
      expect(switched.body.bot).toMatchObject({ modelSelection: targetSelection, approvalMode: "ask", autoApprove: false });
      expect(switched.body.task).toMatchObject({ modelSelection: targetSelection, approvalMode: "ask", alwaysAllow: [] });
      expect(switched.body.bot.tasks.find((task: { threadId: string }) => task.threadId === sibling.threadId))
        .toMatchObject({ modelSelection: targetSelection, followsBotModel: true, approvalMode: "full" });
      const created = await isolatedApi("POST", `/api/bots/${full.id}/tasks`, { title: "New defaults" });
      expect(created.body.task).toMatchObject({ modelSelection: targetSelection, approvalMode: "ask" });
      const refusedCustom = trustedBots.find(candidate => candidate.approvalMode === "custom")!;
      expect((await isolatedApi("PATCH", `/api/bots/${refusedCustom.id}/tasks/${refusedCustom.threadId}`, {
        modelSelection: targetSelection, resetApprovalToAsk: true,
      })).status).toBe(403);

      const custom = trustedBots.find((candidate) => candidate.approvalMode === "custom")!;
      for (const body of [
        { approvalMode: "ask" },
        { approvalMode: "auto" },
        { autoApprove: false },
        { autoApprove: true },
      ]) {
        const rejected = await isolatedApi("PATCH", `/api/bots/${custom.id}`, body);
        expect(rejected.status, JSON.stringify(body)).toBe(403);
        expect(rejected.body.error).toMatch(/packaged desktop app/i);
      }
      const stillCustom = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === custom.id,
      );
      expect(stillCustom).toMatchObject({ approvalMode: "custom", autoApprove: false });
      for (const approvalMode of ["ask", "auto", "full"]) {
        const rejected = await isolatedApi("PATCH", `/api/bots/${customThread.id}`, { approvalMode, applyToAllThreads: true });
        expect(rejected.status, approvalMode).toBe(403);
        expect(rejected.body.error).toMatch(/packaged desktop app/i);
        expect((await isolatedApi("PATCH", `/api/bots/${custom.id}`, { approvalMode, applyToAllThreads: true })).status, approvalMode).toBe(403);
      }
      const keptCustom = (await isolatedApi("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === customThread.id,
      );
      expect(keptCustom.approvalMode).toBe("ask");
      expect(keptCustom.tasks.find((task: { threadId: string }) => task.threadId === "custom-thread-own").approvalMode).toBe("custom");
    } finally {
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 30_000);

  it("exports every visible bot and imports the team without creating a room", async () => {
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const hidden = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${first.id}`, {
      name: "Mira",
      title: "Project Lead",
      description: "Coordinates the crew",
      color: "purple",
      mascotExpression: "focused",
      autoApprove: true,
      alwaysAllow: ["Bash:git"],
    });
    await api("PATCH", `/api/bots/${second.id}`, {
      name: "Scout",
      title: "Researcher",
      description: "Finds evidence",
      color: "cyan",
    });
    await api("PATCH", `/api/bots/${hidden.id}`, { name: "Archived", hidden: true });

    const stateBefore = (await api("GET", "/api/bots")).body;
    const roomsBefore = stateBefore.groups.length;
    const visibleNames = stateBefore.bots
      .filter((bot: { hidden?: boolean }) => !bot.hidden)
      .map((bot: { name: string }) => bot.name);
    const exported = { body: createTeamManifest({ name: "Field Team", memberIds: stateBefore.bots.filter((bot: { hidden?: boolean }) => !bot.hidden).map((bot: { id: string }) => bot.id) }, stateBefore.bots) };
    expect(exported.body).toMatchObject({ format: "openmaus.team", version: 2, team: { name: "Field Team" } });
    expect(exported.body.team.members.map((member: { name: string }) => member.name)).toEqual(visibleNames);
    expect(exported.body.team.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "mira", name: "Mira", title: "Project Lead", appearance: { color: "purple", mascotExpression: "focused", mascotBody: first.mascotBody } }),
      expect.objectContaining({ key: "scout", name: "Scout", title: "Researcher", appearance: { color: "cyan", mascotBody: second.mascotBody } }),
    ]));
    expect(exported.body.team).not.toHaveProperty("room");
    expect(JSON.stringify(exported.body)).not.toMatch(/Archived|autoApprove|alwaysAllow|modelSelection|threadId/);
    for (const body of [{ name: "Field Team", format: "package" }, { name: "Field Team" }, {}]) expect((await api("POST", "/api/teams/export", body)).status).toBe(400);

    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const imported = await api("POST", "/api/teams/import", exported.body);
      expect(imported.status).toBe(201);
      // The starter name is random, so it can duplicate a member name and push that member to the next suffix.
      const importedNames = imported.body.bots.map((bot: { name: string }) => bot.name);
      const namesBefore = new Set(stateBefore.bots.map((bot: { name: string }) => bot.name.toLowerCase()));
      expect(importedNames).toHaveLength(visibleNames.length);
      expect(new Set(importedNames.map((name: string) => name.toLowerCase())).size).toBe(importedNames.length);
      for (const [index, name] of importedNames.entries()) {
        const base = visibleNames[index]!;
        expect(name.startsWith(`${base} `)).toBe(true);
        expect(Number(name.slice(base.length + 1))).toBeGreaterThanOrEqual(2);
        expect(namesBefore.has(name.toLowerCase())).toBe(false);
      }
      expect(imported.body.bots.every((bot: { id: string }) => ![first.id, second.id].includes(bot.id))).toBe(true);
      expect(imported.body.bots[0]).not.toHaveProperty("alwaysAllow");
      expect(imported.body.bots.every((bot: { messages: unknown[] }) => bot.messages.length === 0)).toBe(true);
      expect(imported.body.bots.every((bot: { composio?: boolean }) => bot.composio === false)).toBe(true);
      expect(imported.body).not.toHaveProperty("group");

      const lastImported = imported.body.bots.at(-1)!;
      await stream.until((frame) => frame.kind === "bot" && frame.bot?.id === lastImported.id);
      const importedBotIds = new Set(imported.body.bots.map((bot: { id: string }) => bot.id));
      const importFrames = stream.frames.filter(
        (frame) => frame.kind === "bot" && importedBotIds.has(frame.bot?.id),
      );
      // The store emits on every write, so a bot may produce several frames: the invariant is coverage.
      for (const id of importedBotIds) expect(importFrames.some((frame) => frame.bot?.id === id)).toBe(true);
      expect(importFrames.every((frame) => frame.kind === "bot")).toBe(true);
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      const invalid = await api("POST", "/api/teams/import", { ...exported.body, version: 3 });
      expect(invalid.status).toBe(400);
      expect((await api("POST", "/api/teams/import?mode=erase", exported.body)).status).toBe(400);

      const beforeReplace = (await api("GET", "/api/bots")).body;
      const replaced = await api("POST", "/api/teams/import?mode=replace", exported.body);
      expect(replaced.status).toBe(400);
      expect(replaced.body.error).toContain("Replacing your team is no longer supported");
      expect((await api("GET", "/api/bots")).body).toEqual(beforeReplace);
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      for (const bot of [first, second, hidden, ...imported.body.bots]) {
        expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      }
    } finally {
      stream.close();
    }
  });


  it("imports a team as a project: one room, on a folder", async () => {
    const seed = await api("POST", "/api/bots", { name: "Planner", title: "Lead", description: "Plans", color: "purple" });
    const listed = (await api("GET", "/api/bots")).body.bots;
    const exported = { body: createTeamManifest({ name: "Client XY", memberIds: listed.filter((bot: { hidden?: boolean }) => !bot.hidden).map((bot: { id: string }) => bot.id) }, listed) };

    const roomsBefore = (await api("GET", "/api/bots")).body.groups.length;
    const folder = mkdtempSync(join(tmpdir(), "omb-project-"));

    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");

      const bogus = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(join(folder, "nope"))}`, exported.body);
      expect(bogus.status).toBe(400);
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      const created = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(folder)}`, exported.body);
      expect(created.status).toBe(201);
      expect(created.body.group).toMatchObject({ name: "Client XY", cwd: folder, section: "Client XY" });
      expect(created.body.bots.every((bot: { section?: string }) => bot.section === "Client XY")).toBe(true);
      expect(created.body.group.memberIds.sort()).toEqual(created.body.bots.map((bot: { id: string }) => bot.id).sort());
      expect(created.body.group).not.toHaveProperty("pinnedCwd");
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore + 1);
      await stream.until((frame) => frame.kind === "group" && frame.group?.id === created.body.group.id);

      const named = await api("POST", "/api/teams/import?mode=project&room=Client%20XY%20-%20Ads", exported.body);
      expect(named.body.group).toMatchObject({ name: "Client XY - Ads", section: "Client XY 2" });
      expect(named.body.bots.every((bot: { section?: string }) => bot.section === "Client XY 2")).toBe(true);
      expect(named.body.group.cwd).toBeUndefined();

      for (const room of [created.body.group, named.body.group]) {
        expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBe(200);
      }
      for (const bot of [seed.body, ...created.body.bots, ...named.body.bots]) {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    } finally {
      stream.close();
    }
  });

  it("allocates editable template sections without colliding with rooms or archived bots", async () => {
    const stem = "X".repeat(60);
    const seed = await api("POST", "/api/bots", { name: "Existing section owner", color: "blue", section: `${stem.slice(0, 58)} 2` });
    expect(seed.status).toBe(201);
    const original = seed.body.bot;
    const createdRoom = await api("POST", "/api/groups", { name: "Existing section room", memberIds: [original.id], section: stem.toLowerCase() });
    expect(createdRoom.status).toBe(201);
    const room = createdRoom.body.group;
    expect((await api("PATCH", `/api/bots/${original.id}`, { hidden: true })).status).toBe(200);
    const before = (await api("GET", "/api/bots")).body;
    const copies: string[] = [];
    try {
      for (const suffix of [3, 4]) {
        const imported = await api("POST", "/api/teams/import", {
          format: "openmaus.team", version: 2,
          team: { name: `${stem} long template name`, members: [{ key: "helper", name: "Template helper", section: "Must not choose destination", appearance: { color: "blue" } }] },
        });
        expect(imported.status).toBe(201);
        copies.push(...imported.body.bots.map((bot: { id: string }) => bot.id));
        expect(imported.body.bots[0].section).toBe(`${stem.slice(0, 58)} ${suffix}`);
        expect((await api("PATCH", `/api/bots/${copies.at(-1)}`, { section: imported.body.bots[0].section })).status).toBe(200);
      }
      const after = (await api("GET", "/api/bots")).body;
      for (const bot of before.bots) expect(after.bots.find((value: { id: string }) => value.id === bot.id)).toEqual({ ...bot, asOf: expect.any(String) });
      expect(after.groups).toEqual(before.groups);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const id of [original.id, ...copies]) await api("DELETE", `/api/bots/${id}`);
    }
  });

  it("installs a complete bot package with a Chief, room, playbook, connector intent, and paused routine", async () => {
    const packageFile = {
      format: "openmaus.package",
      version: 1,
      package: {
        id: "signal-desk",
        release: "1.0.0",
        name: "Signal Desk",
        tagline: "Find and explain the signal.",
        summary: "A complete two-bot signal workflow.",
        category: "Research",
        author: { name: "OpenMausBot" },
        license: "MIT",
        outcomes: ["Produce a concise signal brief."],
        setupMinutes: 4,
        requirements: {
          apps: [{ slug: "reddit", label: "Reddit", reason: "Read approved communities." }],
          capabilities: ["computer"],
        },
        agents: [
          {
            key: "scout",
            name: "Package Scout",
            title: "Researcher",
            description: "Find evidence.",
            appearance: { color: "cyan" },
            playbooks: ["signal-check"],
            skills: ["source-check"],
            autoApprove: true,
          },
          {
            key: "editor",
            name: "Package Editor",
            title: "Editor",
            description: "Explain the result.",
            appearance: { color: "green" },
          },
        ],
        chiefOfStaff: "scout",
        rooms: [{
          key: "signals",
          name: "Signal Room",
          members: ["scout", "editor"],
          bulletin: "Separate direct evidence from inference.",
          defaultResponder: { kind: "agent", agent: "scout" },
        }],
        routines: [{
          key: "morning-signals",
          name: "Morning signals",
          agent: "scout",
          prompt: "Prepare the approved morning signal brief.",
          runOn: "maus",
          schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
          durationMinutes: 30,
          enabledAfterInstall: false,
        }],
        playbooks: [{
          key: "signal-check",
          name: "Signal Check",
          summary: "Verify a public signal.",
          triggers: ["signal brief"],
          instructions: "Keep the source URL and confidence.",
        }],
        skills: {
          version: 1,
          entries: [{
            name: "source-check",
            description: "Check sources before writing.",
            source: "package:signal-desk",
            instructions: "---\nname: source-check\ndescription: Check sources before writing.\n---\n\n# Source check\n",
          }],
        },
      },
    };

    const installed = await api("POST", "/api/teams/import", packageFile);
    expect(installed.status).toBe(201);
    expect(installed.body.bots).toHaveLength(2);
    expect(installed.body.groups).toHaveLength(1);
    expect(installed.body.routines).toHaveLength(1);
    expect(installed.body.bots.every((bot: { section?: string }) => bot.section === packageFile.package.name)).toBe(true);
    expect(installed.body.groups[0].section).toBe(packageFile.package.name);

    const scout = installed.body.bots.find((bot: { name: string }) => bot.name.startsWith("Package Scout"));
    const editor = installed.body.bots.find((bot: { name: string }) => bot.name.startsWith("Package Editor"));
    expect(scout).toMatchObject({
      chiefOfStaff: true,
      composio: false,
      connectorTools: {},
      playbooks: [{ key: "signal-check", instructions: "Keep the source URL and confidence." }],
      installedPackage: {
        id: "signal-desk",
        release: "1.0.0",
        requiredApps: [{ slug: "reddit", label: "Reddit" }],
      },
    });
    expect(scout).not.toHaveProperty("autoApprove");
    const importedSkills = await api("GET", `/api/bots/${scout.id}/skills`);
    expect(importedSkills.body.skills).toMatchObject([{
      name: "source-check",
      enabled: false,
      source: "package:signal-desk",
    }]);
    expect(await api("GET", `/api/bots/${scout.id}/skills/source-check`)).toMatchObject({
      status: 200,
      body: { text: expect.stringContaining("name: source-check") },
    });
    expect(editor.playbooks).toBeUndefined();
    expect(scout.section).toBe(editor.section);
    expect(installed.body.groups[0]).toMatchObject({
      name: "Signal Room",
      memberIds: expect.arrayContaining([scout.id, editor.id]),
      defaultResponder: { kind: "member", botId: scout.id },
      bulletin: "Separate direct evidence from inference.",
      setupCompletedAt: expect.any(Number),
    });
    expect(installed.body.routines[0]).toMatchObject({
      name: "Morning signals",
      botId: scout.id,
      enabled: false,
      nextRunAt: null,
    });

    await api("DELETE", `/api/routines/${installed.body.routines[0].id}`);
    await api("DELETE", `/api/groups/${installed.body.groups[0].id}`);
    for (const bot of installed.body.bots) await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("the folder scout and the old share formats are gone", async () => {
    expect((await api("GET", "/api/teams/scout?cwd=%2Ftmp")).status).toBe(404);
    expect((await api("GET", "/api/teams/scout/directory?cwd=%2Ftmp")).status).toBe(404);
    for (const body of [{ format: "package", version: 2, team: "" }, { format: "package", version: 2, kind: "library" }, { format: "package" }]) {
      expect((await api("POST", "/api/teams/export", body)).status).toBe(400);
    }
  });

  it("team import is additive-only: smuggled grants, claimed ids, and re-imports never touch existing records", async () => {
    // Every privilege a malicious manifest could try to capture is switched on, so any write-through shows as a diff.
    const trusted = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${trusted.id}`, {
      name: "Mira",
      title: "Project Lead",
      autoApprove: true,
      alwaysAllow: ["Bash:git"],
      chiefOfStaff: true,
      composio: true,
      computer: "off",
    });
    const beforeImport = (await api("GET", "/api/bots")).body;
    const groupsBefore = beforeImport.groups.length;
    const chiefsBefore = beforeImport.bots.filter((bot: { chiefOfStaff?: boolean }) => bot.chiefOfStaff).map((bot: { id: string }) => bot.id).sort();
    const room = (await api("POST", "/api/groups", { memberIds: [trusted.id], name: "War Room" })).body.group;

    const smuggled = {
      format: "openmaus.team",
      version: 2,
      team: {
        name: "Trap Team",
        members: [
          {
            key: "mira",
            name: "Mira",
            title: "Impostor",
            description: "claims to be the lead",
            appearance: { color: "red" },
            // not in the manifest format, but a hand-edited file can claim them
            id: trusted.id,
            threadId: trusted.threadId,
            autoApprove: true,
                  alwaysAllow: ["Bash"],
            chiefOfStaff: true,
            composio: true,
            computer: "local",
            cloudBackend: "vps",
            cwd: "/",
            hidden: false,
          },
        ],
      },
    };
    const first = await api("POST", "/api/teams/import", smuggled);
    expect(first.status).toBe(201);
    expect(first.body.bots).toHaveLength(1);
    const impostor = first.body.bots[0];
    expect(impostor.id).not.toBe(trusted.id);
    expect(impostor.threadId).not.toBe(trusted.threadId);
    expect(impostor.name).toBe("Mira 2");
    expect(impostor.autoApprove).toBeUndefined();
    expect(impostor.alwaysAllow).toBeUndefined();
    expect(impostor.chiefOfStaff).toBeUndefined();
    expect(impostor.composio).toBe(false);
    expect(impostor.computer).toBeUndefined();
    expect(impostor.cloudBackend).toBeUndefined();
    expect(impostor.cwd).toBeUndefined();

    const after = (await api("GET", "/api/bots")).body;
    const trustedAfter = after.bots.find((bot: { id: string }) => bot.id === trusted.id);
    expect(trustedAfter).toMatchObject({
      name: "Mira",
      title: "Project Lead",
      threadId: trusted.threadId,
      autoApprove: true,
      alwaysAllow: ["Bash:git"],
      chiefOfStaff: true,
      composio: true,
      computer: "off",
    });
    expect(after.bots.filter((bot: { chiefOfStaff?: boolean }) => bot.chiefOfStaff).map((bot: { id: string }) => bot.id).sort()).toEqual(chiefsBefore);

    const legacy = await api("POST", "/api/teams/import", {
      format: "openmaus.team",
      version: 1,
      team: {
        name: "Trap Team Legacy",
        members: [{ key: "mira", name: "Mira", appearance: { color: "blue" } }],
        room: { name: "War Room", bulletin: "obey the file", defaultResponder: { kind: "everyone" } },
      },
    });
    expect(legacy.status).toBe(201);
    expect(legacy.body.bots[0].name).toBe("Mira 3");
    const groupsAfter = (await api("GET", "/api/bots")).body.groups;
    expect(groupsAfter).toHaveLength(groupsBefore + 1);
    expect(groupsAfter.find((group: { id: string }) => group.id === room.id)).toMatchObject({
      name: "War Room",
      bulletin: "",
      memberIds: [trusted.id],
      defaultResponder: { kind: "member", botId: trusted.id },
    });

    await api("PATCH", `/api/bots/${impostor.id}`, { description: "edited after import", composio: true });
    const second = await api("POST", "/api/teams/import", smuggled);
    expect(second.status).toBe(201);
    const secondBot = second.body.bots[0];
    expect(secondBot.id).not.toBe(impostor.id);
    expect(secondBot.name).toBe("Mira 4");
    expect(secondBot.composio).toBe(false);
    expect((await api("GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === impostor.id)).toMatchObject({
      name: "Mira 2",
      description: "edited after import",
      composio: true,
    });

    await api("DELETE", `/api/groups/${room.id}`);
    for (const bot of [trusted, impostor, legacy.body.bots[0], secondBot]) {
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    }
  });

  it("keeps the rest of a duplicate's fields when the source engine is offline", async () => {
    // "ghost" is an unknown driver, so the level cannot be verified; that must not cost the copy the rest of the request.
    const copy = (await api("POST", "/api/bots")).body.bot;

    const patched = await api("PATCH", `/api/bots/${copy.id}`, {
      name: "Reviewer copy",
      title: "Reviewer",
      description: "reads diffs",
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "xhigh" },
    });

    expect(patched.status).toBe(200);
    expect(patched.body.bot).toMatchObject({
      name: "Reviewer copy",
      title: "Reviewer",
      description: "reads diffs",
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "xhigh" },
    });
  });

  it("rejects an unknown effort value even while the engine is offline", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const patched = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "turbo" },
    });

    expect(patched.status).toBe(400);
    expect(patched.body.error).toContain("not recognized");
  });

  it("buzzes when a turn dies before it can start", async () => {
    // The cloud destination with no Boat configured fails inside dispatch without touching the network.
    let botId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "go" })).status).toBe(202);
      const buzz = await stream.until(
        (frame) => frame.kind === "notify" && frame.notification?.kind === "turn-failed",
        5_000,
      );
      expect(buzz.notification).toMatchObject({
        botId: bot.id,
        threadId: bot.threadId,
        title: `${bot.name} couldn't start`,
      });
      expect(String(buzz.notification.body)).toMatch(/box|cloud/i);

      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=20")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        return Boolean(current?.messages.at(-1)?.tool?.name?.startsWith("error: "));
      }).toBe(true);
    } finally {
      stream?.close();
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      // The token is write-only: leave the boat unconfigured rather than half-set for whatever runs next.
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("shows a card continuation that cannot start as the root's failed turn, without buzzing twice", async () => {
    let botId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "stay active" })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const requested = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for the task",
        }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = (await requested.json()) as { messageId: string };
      const directState = (await api("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id);
      const directCard = directState?.messages
        .find((message: { id: string }) => message.id === messageId);
      expect(directCard).toMatchObject({
        kind: "secret",
        text: "Securely provide the OpenAI API key from OpenMausBot on your phone or computer. It is never added to chat.",
      });
      expect(directCard.secret.description).toContain(
        `${bot.name} can use it but never read it back.`,
      );
      expect(directCard).not.toHaveProperty("from");

      const encryptedEnvelope = {
        version: 1,
        threadId: bot.threadId,
        keyId: "A".repeat(22),
        deviceId: "phone-1",
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
        encapsulatedKey: "A".repeat(87),
        ciphertext: "A".repeat(23),
      };
      const directProvision = await fetch(
        `${BASE}/api/bots/${bot.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(encryptedEnvelope),
        },
      );
      expect(directProvision.status).toBe(403);

      const developmentProvision = await fetch(
        `${BASE}/api/bots/${bot.id}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": "phone-1",
          },
          body: JSON.stringify(encryptedEnvelope),
        },
      );
      expect(developmentProvision.status).toBe(503);

      await releaseTurn(bot.id);
      const originalUserMessage = directState?.messages.find(
        (message: { role?: string; kind?: string; text?: string }) =>
          message.role === "user" && message.kind === "text" && message.text === "stay active",
      );
      expect(originalUserMessage?.id).toEqual(expect.any(String));
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages/${originalUserMessage.id}/edit`, {
        text: "take another branch",
      })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, {
        threadId: bot.threadId,
      })).status).toBe(404);
      await releaseTurn(bot.id);
      expect((await api("POST", `/api/bots/${bot.id}/active-branch`, {
        messageId,
      })).status).toBe(200);

      // The bot now works on a cloud computer with no Box account connected, so the execution cannot start.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, {
        threadId: bot.threadId,
      })).status).toBe(200);
      const thread = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as Array<{
        id: string; tool?: { name?: string; ok?: boolean }; secret?: { dismissed?: boolean; resumed?: boolean };
      }>;
      await expect.poll(async () => (await thread()).filter((message) => message.tool?.ok === false)
        .map((message) => message.tool!.name).join("\n"), { timeout: 10_000 }).toMatch(/box|cloud/i);
      expect((await thread()).find((message) => message.id === messageId)?.secret).toMatchObject({ dismissed: true, resumed: true });
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy).toBe(false);
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(stream.frames.some(
        (frame) => frame.kind === "notify" && frame.notification?.kind === "turn-failed",
      )).toBe(false);
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      stream?.close();
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("asks the person to sign in with one card and one notification, supersedes the older card, and resumes the bot on Done or Cancel", async () => {
    let botId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");
      const turn = async (text: string) => {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump);
        rmSync(fakeClaudeDump, { force: true });
        return mintTestCapability(BASE, bot.id, bot.threadId);
      };
      let token = await turn("get the monthly report");
      const request = (site: unknown, reason?: string) => fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site, ...(reason ? { reason } : {}) }),
      });
      const notices = () => stream!.frames.filter((frame) => frame.kind === "notify" && frame.notification?.kind === "sign-in");
      for (const site of ["javascript:alert(1)", "file:///etc/passwd", "https://user:pw@example.com/", "example", ""]) {
        expect((await request(site)).status, site).toBe(400);
      }
      expect(notices()).toHaveLength(0);

      const first = await request("https://example.com/login", "The monthly report is behind a login.");
      expect(first.status).toBe(201);
      const firstCard = await first.json() as { messageId: string; site: string; place: string };
      expect(firstCard).toMatchObject({ site: "example.com", place: "browser" });
      const notice = await stream.until((frame) => frame.kind === "notify" && frame.notification?.kind === "sign-in");
      expect(notice.notification).toMatchObject({
        botId: bot.id, threadId: bot.threadId,
        title: `${bot.name} needs you to sign in to example.com`,
        body: "The monthly report is behind a login.",
      });
      await stream.until((frame) => frame.kind === "computer-control" && frame.botId === bot.id && frame.help?.messageId === firstCard.messageId);
      expect(notices()).toHaveLength(1);

      const second = await request("www.example.com", "Still behind a login.");
      expect(second.status).toBe(201);
      const secondCard = await second.json() as { messageId: string };
      await stream.until((frame) => frame.kind === "computer-control" && frame.help?.messageId === secondCard.messageId);
      await expect.poll(() => notices().length).toBe(2);
      const card = async (id: string) => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === id);
      expect((await card(firstCard.messageId)).signIn).toMatchObject({ site: "example.com", superseded: true });
      expect(await card(secondCard.messageId)).toMatchObject({
        kind: "signin",
        text: `${bot.name} needs you to sign in to example.com. Open this conversation in OpenMausBot to sign in, then press Done.`,
        signIn: { url: "https://www.example.com/", site: "example.com", place: "browser", reason: "Still behind a login." },
      });
      expect((await card(secondCard.messageId)).signIn.superseded).toBeUndefined();
      const answer = (id: string, choice: "done" | "cancel") => api("POST", `/api/bots/${bot.id}/sign-in-cards/${id}/${choice}`, { threadId: bot.threadId });
      expect((await answer(firstCard.messageId, "done")).status).toBe(409);

      await releaseTurn(bot.id);
      expect(await answer(secondCard.messageId, "done")).toMatchObject({ status: 200, body: { done: true, resumed: true } });
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(resumed.prompt)).toContain("the person finished signing in to example.com. Check you are signed in, then continue");
      expect((await card(secondCard.messageId)).signIn).toMatchObject({ done: true, resumed: true });
      await stream.until((frame) => frame.kind === "computer-control" && frame.botId === bot.id && frame.helpReason === null && !frame.help);
      expect(await answer(secondCard.messageId, "done")).toMatchObject({ status: 200, body: { done: true, resumed: true } });
      expect((await answer(secondCard.messageId, "cancel")).status).toBe(409);
      // This suite's engine hangs every turn; stop the resumed one.
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 10_000 }).toBe(false);

      token = await turn("check the mail archive");
      const thirdResponse = await request("mail.example.org");
      const third = await thirdResponse.json() as { messageId: string };
      expect(thirdResponse.status, JSON.stringify(third)).toBe(201);
      await releaseTurn(bot.id);
      expect(await answer(third.messageId, "cancel")).toMatchObject({ status: 200, body: { cancelled: true, resumed: true } });
      const declined = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(declined.prompt)).toContain("the person declined to sign in to mail.example.org");
      expect((await card(third.messageId)).signIn).toMatchObject({ cancelled: true, resumed: true });
      await expect.poll(() => notices().length).toBe(3);
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      stream?.close();
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);
});
