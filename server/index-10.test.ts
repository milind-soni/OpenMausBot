// Part 10 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { BASE, FAKE_MCP_SERVER, api, drainSharedServer, fakeClaudeDump, home, mintTestCapability, readJsonFileWhenReady, releaseTurn, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("mounts the verification skill into a real turn when its trigger appears", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "/create-verification-skill for my notes app",
      })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system = seen.systemPrompt ?? "";
      expect(system).toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain("skill_manage");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps an always-allowed MCP read after its server is restarted, for that tool on that server only, until it is removed in Settings", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Wren" })).body.bot;
    const conns: Socket[] = [];
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "ledger", command: process.execPath, args: ["--experimental-strip-types", FAKE_MCP_SERVER] })).status).toBe(201);
      expect((await api("PATCH", "/api/mcp/servers/ledger", { enabled: true })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-haiku-4-5" }, approvalMode: "auto" })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "read my ledger" })).status).toBe(202);
      const dump = z.object({ askSocket: z.string() }).parse(await readJsonFileWhenReady(fakeClaudeDump));
      const raise = async (id: string, summary: string, tool: string) => {
        const conn = connect(dump.askSocket);
        conns.push(conn);
        const answered = new Promise<{ behavior: string }>((resolve) => {
          let buf = "";
          conn.on("data", (chunk) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        await new Promise<void>((resolve, reject) => { conn.on("connect", resolve); conn.on("error", reject); });
        conn.write(JSON.stringify({ t: "ask", id, tool, input: { command: summary } }) + "\n");
        return answered;
      };
      type Card = { subtitle: string; requestId?: string; allowKey?: string };
      const cards = async (): Promise<Card[]> => (await api("GET", "/api/bots?messages=40")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id).messages.flatMap((m: { card?: Card }) => (m.card ? [m.card] : []));
      const card = async (summary: string): Promise<Card> => {
        await expect.poll(async () => (await cards()).find((shown) => shown.subtitle === summary)).toBeTruthy();
        return (await cards()).find((shown) => shown.subtitle === summary)!;
      };

      const first = raise("ask-entries-1", "list entries", "mcp__ledger__list_entries");
      const asked = await card("list entries");
      expect(asked.allowKey).toMatch(/^provider-tool:claude:ledger:list_entries:[a-f0-9]{16}$/);
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: asked.allowKey })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: asked.requestId, behavior: "allow" })).status).toBe(200);
      await expect(first).resolves.toMatchObject({ behavior: "allow" });

      // Saving it as on again starts it anew, as a bot's restart of it, an edit or a changed Vault key do.
      expect((await api("PATCH", "/api/mcp/servers/ledger", { enabled: true })).status).toBe(200);
      await expect(raise("ask-entries-2", "list entries after a restart", "mcp__ledger__list_entries")).resolves.toMatchObject({ behavior: "allow" });
      expect((await cards()).some((shown) => shown.subtitle === "list entries after a restart")).toBe(false);

      // The grant is for that tool alone: another read on the same server still asks, under that server's same fingerprint.
      const other = raise("ask-accounts", "list accounts", "mcp__ledger__list_accounts");
      const otherCard = await card("list accounts");
      expect(otherCard.allowKey).toBe(asked.allowKey!.replace(":list_entries:", ":list_accounts:"));
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: otherCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(other).resolves.toMatchObject({ behavior: "deny" });
      // A tool that sends has no saved grant to offer at all, restart or not.
      const send = raise("ask-send", "send the ledger", "mcp__ledger__send_email");
      const sendCard = await card("send the ledger");
      expect(sendCard.allowKey).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: sendCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(send).resolves.toMatchObject({ behavior: "deny" });
      expect((await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).alwaysAllow).toEqual([asked.allowKey]);

      // Removed in Settings → Access: the thread it was given in and the turn now running stop allowing it too.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { alwaysAllow: [] })).status).toBe(200);
      const saved = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
      expect([saved.alwaysAllow, ...saved.tasks.map((task: { alwaysAllow?: string[] }) => task.alwaysAllow ?? [])].flat()).toEqual([]);
      const afterRemoval = raise("ask-entries-3", "list entries once removed", "mcp__ledger__list_entries");
      const askedAgain = await card("list entries once removed");
      expect(askedAgain.allowKey).toBe(asked.allowKey);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: askedAgain.requestId, behavior: "deny" })).status).toBe(200);
      await expect(afterRemoval).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      for (const conn of conns) conn.destroy();
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", "/api/mcp/servers/ledger").catch(() => undefined);
    }
  });

  it("mounts the data-dashboards skill, with the folder that holds its template, when the person asks for a dashboard", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Build me a sales dashboard from orders.csv",
      })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system = seen.systemPrompt ?? "";
      const root = /<openmaus-skill id="data-dashboards" version="[^"]+" root="([^"]+)">/.exec(system)?.[1];
      expect(root).toBeTruthy();
      expect(existsSync(join(root!, "dashboard.html"))).toBe(true);
      expect(system).toContain("publish_page");
      expect(system).not.toContain('<openmaus-skill id="create-verification-skill"');
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("injects the bot's standing instructions (soul) into a real turn, directly after the persona", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "File bugs. Never file noise.",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const system: string = seen.systemPrompt ?? "";
      expect(system.startsWith("You are Kiwi, a personal bot in OpenMausBot. Role: Tracker.")).toBe(true);
      const persona = "You are Kiwi, a personal bot in OpenMausBot. Role: Tracker.";
      const afterPersona = system.slice(persona.length);
      expect(afterPersona.startsWith("\n\nYour standing instructions follow.")).toBe(true);
      expect(system).toContain("--- BEGIN STANDING INSTRUCTIONS (SOUL.md, 28 bytes) ---\nFile bugs. Never file noise.\n--- END STANDING INSTRUCTIONS ---");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("ends a Chief of Staff's team section at the roster, in the preview and in a real turn", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Atlas", section: "Roster end" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const roster = "Current Roster end department (your team):\n- No other visible bots are available yet.";

      const sections = (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections as Array<{ id: string; text: string }>;
      const team = sections.find((section) => section.id === "coordination")?.text ?? "";
      expect(team).toContain("the Chief of Staff for the Roster end department: their one point of contact.");
      expect(team).toContain(roster);
      expect(team.split("\n").at(-1)).toMatch(/^- /);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system).toContain(roster);
      expect(system).not.toContain("OPENMAUSBOT STATUS");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("saves Record browser steps as a true-or-false bot setting, shown to the app", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Visitor" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: "yes" })).status).toBe(400);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: true })).status).toBe(200);
      const listed = async () => (await api("GET", "/api/bots")).body.bots.find((entry: { id: string }) => entry.id === bot.id);
      expect((await listed()).recordBrowserSteps).toBe(true);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { recordBrowserSteps: false })).status).toBe(200);
      expect((await listed()).recordBrowserSteps).toBe(false);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("Works on: Off withholds the browser and tells the model why", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Orbit" })).body.bot;
    try {
      expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      const previewIds = async () =>
        (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections
          .map((section: { id: string }) => section.id);
      const previewText = async () =>
        (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections
          .map((section: { text: string }) => section.text).join("");

      expect(await previewIds()).not.toContain("plan");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      const ids = await previewIds();
      expect(ids).toContain("plan");
      expect(ids).not.toContain("browser");
      const text = await previewText();
      expect(text).toContain("\"Works on\" setting is Off");
      expect(text).toContain("no computer and no built-in browser");

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open a browser and check my calendar" })).status).toBe(202);
      const dispatched = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(dispatched).toContain("\"Works on\" setting is Off");
      expect(dispatched).not.toContain("browser_navigate");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PATCH", "/api/config", { features: { browser: false } });
    }
  });

  it("does not coach an ordinary request even when the bot profile is blank", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Blank" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      let system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system.startsWith("You are Blank, a personal bot in OpenMausBot.")).toBe(true);
      expect(system).not.toContain("at most four questions");
      expect(system).toContain("propose_profile");

      const preview = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(preview.body.sections.map((s: { id: string }) => s.id)).not.toContain("setup");

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      // Interrupt only requests a stop; the child can still be shutting down.
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { description: "Files bugs." })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello again" })).status).toBe(202);
      system = (await readJsonFileWhenReady<{ systemPrompt: string }>(fakeClaudeDump, 15_000)).systemPrompt;
      expect(system).not.toContain("at most four questions");
      expect((await api("GET", `/api/bots/${bot.id}/system-prompt`)).body.sections.map((s: { id: string }) => s.id)).not.toContain("setup");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("mounts the USB phone server on every turn, whatever its words: they pick only the phone skill's instructions", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Phone words" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      for (const [text, instructed] of [["hello", false], ["open the Uber app on my Android", true], ["thanks", false]] as const) {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        const seen = await readJsonFileWhenReady<{ systemPrompt: string; mcpConfig: { mcpServers: Record<string, unknown> } }>(fakeClaudeDump, 15_000);
        expect(seen.mcpConfig.mcpServers.phone, text).toBeDefined();
        expect(seen.systemPrompt.includes('<openmaus-skill id="phone-harness"'), text).toBe(instructed);
        expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      }
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("re-enters setup mode for a configured bot when the user sends /setup, and rewrites the turn text", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", description: "Files bugs." })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "Never file noise.",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "/setup watch Discord too" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string; prompt?: { message?: { content?: unknown } } }>(fakeClaudeDump, 15_000);
      const system: string = seen.systemPrompt ?? "";
      const soulEnd = system.indexOf("--- END STANDING INSTRUCTIONS ---") + "--- END STANDING INSTRUCTIONS ---".length;
      expect(soulEnd).toBeGreaterThan(0);
      expect(system.slice(soulEnd).startsWith("\n\nThe user explicitly asked you to set yourself up")).toBe(true);
      // Extract the user text the way fake-claude-cli.ts promptText() does.
      const content: unknown = seen.prompt?.message?.content;
      const userText: string = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((block: { type?: string }) => block?.type === "text")
              .map((block: { text?: string }) => block.text ?? "")
              .join("")
          : "";
      expect(userText).toContain("Set yourself up for this job: watch Discord too");
      expect(userText).not.toContain("/setup");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  describe("Set me up under a new bot's greeting", () => {
    type Seen = { systemPrompt?: string; prompt?: { message?: { content?: unknown } } };
    const userText = (seen: Seen): string => {
      const content: unknown = seen.prompt?.message?.content;
      return typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((block: { type?: string }) => block?.type === "text").map((block: { text?: string }) => block.text ?? "").join("") : "";
    };
    const blankBot = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name })).body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      return bot;
    };
    const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
    const task = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots
      .find((candidate: { id: string }) => candidate.id === botId)?.tasks?.find((one: { threadId: string }) => one.threadId === threadId);
    const turn = async (botId: string, text: string, threadId?: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text, ...(threadId ? { threadId } : {}) })).status).toBe(202);
      const seen = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
      await releaseTurn(botId);
      return seen;
    };

    it("answers the press at once with the bot's own line and no model, and keeps the waiting mark on the server", async () => {
      const bot = await blankBot("Press");
      try {
        expect(bot.messages[0]).toMatchObject({ role: "bot", kind: "text", text: "Hi, I'm Press. What would you like me to do?", setupOffer: true });
        rmSync(fakeClaudeDump, { force: true });
        const pressed = await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId });
        expect(pressed.status).toBe(200);
        const rows = await messages(bot.threadId);
        expect(rows.map((row) => [row.role, row.setupOffer ?? null])).toEqual([["bot", true], ["bot", null]]);
        expect(rows[1].text).toMatch(/^Great\. Tell me what you'd like help with/);
        expect(await task(bot.id, bot.threadId)).toMatchObject({ setupRequest: { at: rows[1].at } });
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).body).toEqual({ ok: true, already: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(existsSync(fakeClaudeDump)).toBe(false);
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("runs the person's next line as setup while the chat keeps their words; other conversations and a cancel leave it alone", async () => {
      const bot = await blankBot("Next line");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const other = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Elsewhere" })).body.task;
        const elsewhere = await turn(bot.id, "hello over here", other.threadId);
        expect(elsewhere.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
        expect(await task(bot.id, bot.threadId)).toMatchObject({ setupRequest: expect.any(Object) });

        const setup = await turn(bot.id, "sort my inbox every morning", bot.threadId);
        expect(setup.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(setup)).toContain("Set yourself up for this job: sort my inbox every morning");
        expect(userText(setup)).not.toContain("/setup");
        const line = (await messages(bot.threadId)).find((row) => row.role === "user");
        expect(line).toMatchObject({ text: "sort my inbox every morning", setupRequest: true });
        expect((await task(bot.id, bot.threadId))?.setupRequest).toBeUndefined();

        const after = await turn(bot.id, "thanks", bot.threadId);
        expect(after.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("forgets the request when its chip is closed", async () => {
      const bot = await blankBot("Cancelled");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        expect((await api("DELETE", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        expect((await task(bot.id, bot.threadId))?.setupRequest).toBeUndefined();
        const plain = await turn(bot.id, "sort my inbox every morning", bot.threadId);
        expect(plain.systemPrompt).not.toContain("The user explicitly asked you to set yourself up");
        expect(userText(plain)).not.toContain("Set yourself up for this job");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("reads a queued line the same way, once the bot has a free slot", async () => {
      const bot = await blankBot("Queued setup");
      try {
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        // The bot's main thread is never at capacity, and it stays on the first conversation: make the holder main so the
        // greeting's thread waits for the slot.
        expect((await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: holder.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "sort my inbox", threadId: bot.threadId, dataContext: { cardId: "c_2" } });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(() => existsSync(fakeClaudeDump) && userText(JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen).includes("sort my inbox"),
          { timeout: 15_000 }).toBe(true);
        const seen = JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen;
        await releaseTurn(bot.id);
        expect(seen.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(seen)).toContain("Set yourself up for this job: sort my inbox\n\n<data-context>");
        expect(userText(seen)).toContain('"cardId":"c_2"');
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("tells a Chief that sets itself up to stay the Chief", async () => {
      const bot = await blankBot("Chief setup");
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true })).status).toBe(200);
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        const setup = await turn(bot.id, "keep an eye on my inbox", bot.threadId);
        expect(setup.systemPrompt).toContain("You are also the Chief of Staff, and setting yourself up does not change that");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("never offers it to a bot made with a description", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Described", description: "Files bugs." })).body.bot;
      try {
        expect(bot.messages[0].setupOffer).toBeUndefined();
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        expect(await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).toEqual({
          status: 409, body: { error: "This bot already has instructions. To change its job, type /setup and what you'd like it to do.", errorKey: "serverError.setup.hasInstructions" },
        });
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("refuses the press when the bot's AI cannot set it up", async () => {
      const bot = (await api("POST", "/api/bots", { name: "No tools" })).body.bot;
      try {
        // A plain chat model with its tools off cannot propose a profile.
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "plainApi", model: "fixture-plain-model" } })).status).toBe(200);
        expect(await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).toEqual({
          status: 409, body: { error: "This bot's AI can't set it up by itself. Tell the bot what you'd like it to do instead.", errorKey: "serverError.setup.noTools" },
        });
        expect(await messages(bot.threadId)).toHaveLength(1);
      } finally {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("reads the line as a typed /setup would, with the Data tab's context after the words, and an edit of it sets up again", async () => {
      const bot = await blankBot("Edited setup");
      try {
        expect((await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId: bot.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "sort my inbox", threadId: bot.threadId, dataContext: { cardId: "c_1" } })).status).toBe(202);
        const first = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(first)).toContain("Set yourself up for this job: sort my inbox\n\n<data-context>");
        expect(userText(first)).toContain('"cardId":"c_1"');
        const line = (await messages(bot.threadId)).find((row) => row.role === "user");
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { text: "sort my inbox and my calendar", threadId: bot.threadId })).status).toBe(202);
        const edited = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(edited.systemPrompt).toContain("The user explicitly asked you to set yourself up");
        expect(userText(edited)).toContain("Set yourself up for this job: sort my inbox and my calendar");
        expect((await messages(bot.threadId)).find((row) => row.role === "user" && row.text === "sort my inbox and my calendar")).toMatchObject({ setupRequest: true });
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });

  describe("a browser pick sent while the bot works", () => {
    const pick = { kind: "browser", what: "element", pageUrl: "https://example.com/checkout", title: "Checkout", viewport: { width: 1280, height: 800 },
      rect: { x: 10, y: 20, width: 80, height: 30 }, element: { tag: "button", role: "button", text: "Place order", selector: "#go", html: "<button id=\"go\">Place order</button>" } };
    const chip = [{ appId: "", label: "“Place order” on example.com" }];
    const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
    const newBot = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name })).body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      return bot;
    };

    it("keeps its chip on the line when the words are steered into the running turn", async () => {
      const bot = await newBot("Steered pick");
      try {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "start working", threadId: bot.threadId })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        const steered = await api("POST", `/api/bots/${bot.id}/messages`, { text: "make this green", threadId: bot.threadId, pointed: [pick] });
        expect(steered.status, JSON.stringify(steered.body)).toBe(202);
        expect(steered.body.message).toMatchObject({ steered: true, text: "make this green", pointed: chip });
        expect((await lines(bot.threadId)).find((row) => row.text === "make this green")).toMatchObject({ pointed: chip });
        await releaseTurn(bot.id);
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("keeps its chip on the line when the words wait in the queue for a free slot", async () => {
      const bot = await newBot("Queued pick");
      try {
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        expect((await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: holder.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "make this green", threadId: bot.threadId, pointed: [pick] });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(async () => (await lines(bot.threadId)).find((row) => row.text === "make this green") ?? null, { timeout: 15_000 })
          .toMatchObject({ role: "user", pointed: chip });
        await readJsonFileWhenReady(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });

  describe("a line that @-tags connected apps", () => {
    type Seen = { prompt?: { message?: { content?: unknown } } };
    const userText = (seen: Seen): string => {
      const content: unknown = seen.prompt?.message?.content;
      return typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((block: { type?: string }) => block?.type === "text").map((block: { text?: string }) => block.text ?? "").join("") : "";
    };
    const NOTE = "[The person tagged a connected app in this message. For this message, use its tools first, and other tools only for what it cannot do. Gmail: call gmail.search_emails";

    it("tells the turn to use the tagged app first, for that line only", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Tagger" })).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "@Gmail find the invoice", apps: ["gmail"] })).status).toBe(202);
        const tagged = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(tagged)).toContain(NOTE);
        expect(userText(tagged).indexOf(NOTE)).toBeLessThan(userText(tagged).indexOf("@Gmail find the invoice"));
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "and the receipt" })).status).toBe(202);
        const next = await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        await releaseTurn(bot.id);
        expect(userText(next)).not.toContain("The person tagged");
      } finally {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });

    it("keeps the note with a line that waits for a free slot", async () => {
      const bot = (await api("POST", "/api/bots", { name: "Queued tagger" })).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
        expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
        const holder = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Hold the slot" })).body.task;
        expect((await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: holder.threadId })).status).toBe(200);
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hold the one slot", threadId: holder.threadId })).status).toBe(202);
        await readJsonFileWhenReady<Seen>(fakeClaudeDump, 15_000);
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "@Gmail find the invoice", threadId: bot.threadId, apps: ["gmail"] });
        expect(queued.body).toMatchObject({ queued: true, reason: "capacity" });
        rmSync(fakeClaudeDump, { force: true });
        await releaseTurn(bot.id);
        await expect.poll(() => existsSync(fakeClaudeDump) && userText(JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen).includes("find the invoice"),
          { timeout: 15_000 }).toBe(true);
        const seen = JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as Seen;
        await releaseTurn(bot.id);
        expect(userText(seen)).toContain(NOTE);
      } finally {
        await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } });
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    });
  });

  it("tells a /setup turn to connect an app itself when its connected-apps tools are mounted, and names the switch when they are off", async () => {
    // This suite's server has the managed connected-apps service (the stub broker).
    type Dump = { systemPrompt: string; mcpConfig: { mcpServers: Record<string, unknown> } };
    const setupTurn = async (botId: string) => {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${botId}/messages`, { text: "/setup set up my Gmail" })).status).toBe(202);
      return readJsonFileWhenReady<Dump>(fakeClaudeDump, 15_000);
    };
    const on = (await api("POST", "/api/bots", { name: "Inbox" })).body.bot;
    const off = (await api("POST", "/api/bots", { name: "Quiet inbox" })).body.bot;
    try {
      for (const bot of [on, off]) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      const mounted = await setupTurn(on.id);
      expect(mounted.mcpConfig.mcpServers.composio).toBeDefined();
      expect(mounted.systemPrompt).toContain("make COMPOSIO_MANAGE_CONNECTIONS for its toolkit (for example gmail) your last tool call");
      expect(mounted.systemPrompt).toContain("The user gets a Connect card in this chat");
      expect(mounted.systemPrompt).not.toContain("point them to the Access section");

      expect((await api("PATCH", `/api/bots/${off.id}`, { composio: false })).status).toBe(200);
      const switchedOff = await setupTurn(off.id);
      expect(switchedOff.mcpConfig.mcpServers.composio).toBeUndefined();
      expect(switchedOff.systemPrompt).toContain("ask the user to turn on Connected apps in your settings under Access");
      expect(switchedOff.systemPrompt).not.toContain("COMPOSIO_MANAGE_CONNECTIONS");
    } finally {
      for (const bot of [on, off]) {
        await api("POST", `/api/bots/${bot.id}/interrupt`);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    }
  });

  it("never lets an out-of-band SOUL.md edit reach the prompt, and surfaces it as drift instead", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        soul: "Record text.",
      })).status).toBe(200);
      // An edit made directly to the mirror file, bypassing the app entirely.
      writeFileSync(join(home, ".openmausbot", "bots", bot.id, "SOUL.md"), "File text.");
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      const seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump, 15_000);
      const systemPrompt: string = seen.systemPrompt ?? "";
      expect(systemPrompt).toContain("Record text.");
      expect(systemPrompt).not.toContain("File text.");
      const bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((candidate: { id: string }) => candidate.id === bot.id)?.soulDrift).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("mounts the verification skill only for the latest channel request", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    let room: any;
    try {
      room = (await api("POST", "/api/groups", {
        name: "Verification skill room",
        memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
      })).body.group;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "/create-verification-skill for my mobile app",
      })).status).toBe(202);
      let seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump);
      let system = seen.systemPrompt ?? "";
      expect(system).toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain('<openmaus-skill id="phone-harness"');
      expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "now give me a short status update",
      })).status).toBe(202);
      seen = await readJsonFileWhenReady<{ systemPrompt?: string }>(fakeClaudeDump);
      system = seen.systemPrompt ?? "";
      expect(system).not.toContain('<openmaus-skill id="create-verification-skill"');
      expect(system).toContain('<openmaus-skill id="phone-harness"');
    } finally {
      if (room) {
        expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
        await expect.poll(async () => {
          const state = (await api("GET", "/api/bots?messages=0")).body;
          const currentRoom = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
          const currentBot = state.bots.find((candidate: { id: string }) => candidate.id === bot.id);
          return {
            working: currentRoom?.working,
            busyBotId: currentRoom?.busyBotId,
            botBusy: currentBot?.busy,
          };
        }, { timeout: 5_000 }).toEqual({ working: false, busyBotId: null, botBusy: false });
        expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBe(200);
      }
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    }
  });

  it("keeps skill authoring on by default and persists an explicit opt-out", async () => {
    const before = await api("GET", "/api/config");
    expect(before.status).toBe(200);
    expect(before.body.features).toEqual({ browser: false, skillAuthoring: true, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: false, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", skillBurger: true, threadTabs: false, suggestedReplies: true, promotions: true, pointAndAsk: false, roomFeed: true, roomFeedSince: expect.any(Number), usbPhoneTakeover: false });
    const untouched = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(untouched.features?.skillAuthoring).toBeUndefined();
    expect(untouched.features?.skillReview).toBeUndefined();
    expect(untouched.features?.sharedComputers).toBeUndefined();

    const saved = await api("PATCH", "/api/config", {
      features: { skillAuthoring: false },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.features).toEqual({ browser: false, skillAuthoring: false, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: false, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", skillBurger: true, threadTabs: false, suggestedReplies: true, promotions: true, pointAndAsk: false, roomFeed: true, roomFeedSince: expect.any(Number), usbPhoneTakeover: false });

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    // Earlier browser coverage may have persisted its own toggle: opting out must preserve sibling settings.
    expect(disk.features).toEqual({ ...untouched.features, skillAuthoring: false });

    const resume = await api("PATCH", "/api/config", { features: { continueAfterLimit: true } });
    expect(resume.body.features.continueAfterLimit).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8")).features.continueAfterLimit).toBe(true);
    await api("PATCH", "/api/config", { features: { continueAfterLimit: false } });
    // The room feed has no switch: an older client's roomFeed is dropped, never saved, and the feed stays reported.
    const burger = await api("PATCH", "/api/config", { features: { skillBurger: false, threadTabs: true, roomFeed: false } });
    expect(burger.body.features).toMatchObject({ skillBurger: false, threadTabs: true, roomFeed: true });
    const kept = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8")).features;
    expect(kept).toMatchObject({ skillBurger: false, threadTabs: true });
    expect(kept.roomFeed).toBeUndefined();
    const quiet = await api("PATCH", "/api/config", { features: { suggestedReplies: false } });
    expect(quiet.body.features).toMatchObject({ suggestedReplies: false });
    await api("PATCH", "/api/config", { features: { skillBurger: true, threadTabs: false, suggestedReplies: true } });

    const tools = await api("PATCH", "/api/config", { features: { showToolCalls: true } });
    expect(tools.status).toBe(200);
    expect(tools.body.features).toEqual({ browser: false, skillAuthoring: false, skillReview: false, skillReviewSteps: 10, skillsLibrary: false, shareLearnedSkills: "off", showToolCalls: true, sharedComputers: false, claudeUserMcp: false, continueAfterLimit: false, claudeUserSkills: false, autoRecall: true, roomMemoryCapture: false, parallelRoomJobs: true, savedSteps: true, savedStepsHere: process.platform === "darwin", skillBurger: true, threadTabs: false, suggestedReplies: true, promotions: true, pointAndAsk: false, roomFeed: true, roomFeedSince: expect.any(Number), usbPhoneTakeover: false });

    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { skillAuthoring: true });
      const listing = await fetch(
        `${BASE}/api/internal/skills?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(listing.status).toBe(403);
      expect((await listing.json() as { error: string }).error).toBe("skill authoring is not enabled in Settings");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }

    await api("PATCH", "/api/config", { features: { skillAuthoring: true, showToolCalls: false } });
  });

  it("shows a Chief another bot's skill state and marks a skill whose files changed after review as blocked", async () => {
    const chief = (await api("POST", "/api/bots", { name: "Skills chief" })).body.bot;
    const target = (await api("POST", "/api/bots", { name: "Skills target" })).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
      const skillMd = "---\nname: target-notes\ndescription: Keeps notes.\n---\n\n# Target notes\n";
      expect((await api("POST", `/api/bots/${target.id}/skill-template`, {
        name: "target-notes", description: "Keeps notes.", source: "test", text: skillMd, enabled: true,
      })).status).toBe(201);

      const chiefToken = await mintTestCapability(BASE, chief.id, chief.threadId, { skillAuthoring: true });
      const read = async (botId?: string) => {
        const query = new URLSearchParams({ fromBotId: chief.id, fromThreadId: chief.threadId });
        if (botId) query.set("forBotId", botId);
        const response = await fetch(`${BASE}/api/internal/skills?${query.toString()}`, { headers: { authorization: `Bearer ${chiefToken}` } });
        return { status: response.status, body: (await response.json()) as { bot?: { id: string; name: string }; skills?: Array<{ name: string; enabled: boolean; blocked?: boolean }>; staged?: unknown; error?: string } };
      };

      const listed = await read(target.id);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(listed.body.bot).toEqual({ id: target.id, name: target.name });
      expect(listed.body.skills).toEqual([expect.objectContaining({ name: "target-notes", enabled: true })]);
      expect(listed.body).not.toHaveProperty("staged");
      expect((await read("bot-missing")).status).toBe(404);

      const targetToken = await mintTestCapability(BASE, target.id, target.threadId, { skillAuthoring: true });
      const notChief = await fetch(`${BASE}/api/internal/skills?fromBotId=${target.id}&fromThreadId=${target.threadId}&forBotId=${chief.id}`, {
        headers: { authorization: `Bearer ${targetToken}` },
      });
      expect(notChief.status).toBe(403);
      expect(((await notChief.json()) as { error: string }).error).toContain("only a Chief of Staff");

      const file = join(home, ".openmausbot", "workspaces", target.id, "skills", "target-notes", "SKILL.md");
      writeFileSync(file, `${skillMd}\nchanged outside OpenMausBot\n`);
      const skill = async () => (await api("GET", `/api/bots/${target.id}/skills`)).body.skills.find((entry: { name: string }) => entry.name === "target-notes");
      expect(await skill()).toMatchObject({ name: "target-notes", enabled: false, blocked: true });
      expect((await read(target.id)).body.skills).toEqual([expect.objectContaining({ name: "target-notes", enabled: false, blocked: true })]);

      const notices = async () => (await api("GET", "/api/notifications")).body.notifications
        .filter((entry: { kind: string; botId: string }) => entry.kind === "notice" && entry.botId === target.id);
      expect(await notices()).toEqual([expect.objectContaining({ body: expect.stringContaining("target-notes") })]);
      await read(target.id);
      expect(await notices()).toHaveLength(1);

      writeFileSync(file, skillMd);
      expect(await skill()).toMatchObject({ name: "target-notes", enabled: true });
      writeFileSync(file, `${skillMd}\nchanged again\n`);
      expect(await skill()).toMatchObject({ enabled: false, blocked: true });
      expect(await notices()).toHaveLength(2);
    } finally {
      await api("DELETE", `/api/bots/${chief.id}`);
      await api("DELETE", `/api/bots/${target.id}`);
    }
  });

  it("refuses to delete a bot while it owns an active channel turn", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Deletion safety",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    try {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "keep working" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const deletion = await api("DELETE", `/api/bots/${bot.id}`);
      expect(deletion.status).toBe(409);
      expect(deletion.body.error).toMatch(/stop.*channel/i);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some(
        (candidate: { id: string }) => candidate.id === bot.id,
      )).toBe(true);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("creates, edits, lists, and deletes scheduled multi-bot calls", async () => {
    const first = (await api("POST", "/api/bots", { name: "Call host" })).body.bot;
    const second = (await api("POST", "/api/bots", { name: "Call guest" })).body.bot;
    let callId = "";
    try {
      const invalidCreate = await api("POST", "/api/calendar-calls", {
        name: "",
        botIds: [],
        schedule: { type: "once", at: Date.now() + 60_000 },
      });
      expect(invalidCreate.status).toBe(400);

      const created = await api("POST", "/api/calendar-calls", {
        name: "Weekly bot sync",
        description: "Review priorities.",
        botIds: [first.id, second.id],
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
        attachments: [],
      });
      expect(created.status).toBe(201);
      callId = created.body.call.id;
      expect(created.body.call).toMatchObject({
        name: "Weekly bot sync",
        botIds: [first.id, second.id],
        durationMinutes: 30,
      });

      const edited = await api("PATCH", `/api/calendar-calls/${callId}`, {
        schedule: { type: "daily", time: "11:15", weekdays: [1, 2, 3, 4, 5] },
      });
      expect(edited.status).toBe(200);
      expect(edited.body.call.schedule).toEqual({ type: "daily", time: "11:15", weekdays: [1, 2, 3, 4, 5] });
      const fiveMinutePatch = await api("PATCH", `/api/calendar-calls/${callId}`, { durationMinutes: 5 });
      expect(fiveMinutePatch.status).toBe(200);
      expect(fiveMinutePatch.body.call.durationMinutes).toBe(5);
      const invalidPatch = await api("PATCH", `/api/calendar-calls/${callId}`, { durationMinutes: 4 });
      expect(invalidPatch.status).toBe(400);
      expect((await api("GET", "/api/calendar-calls")).body.calls).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: callId, name: "Weekly bot sync", durationMinutes: 5 })]),
      );

      expect((await api("DELETE", `/api/calendar-calls/${callId}`)).status).toBe(200);
      callId = "";
      expect((await api("PATCH", "/api/calendar-calls/missing", { name: "Nope" })).status).toBe(404);
    } finally {
      if (callId) await api("DELETE", `/api/calendar-calls/${callId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${first.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${second.id}`).catch(() => undefined);
    }
  });

  it("opens one calendar room and posts the scheduled seed to everyone", async () => {
    const modelSelection = { instanceId: "ghost", model: "ghost-1" };
    const first = (await api("POST", "/api/bots", { name: "Calendar researcher", modelSelection })).body.bot;
    const second = (await api("POST", "/api/bots", { name: "Calendar writer", modelSelection })).body.bot;
    let callId = "";
    let roomId = "";
    try {
      const created = await api("POST", "/api/calendar-calls", {
        name: "Launch room",
        description: "Review the launch plan.",
        botIds: [first.id, second.id],
        schedule: { type: "once", at: Date.now() - 100 },
        durationMinutes: 30,
        attachments: [{
          id: "launch-brief",
          name: "Launch brief.txt",
          path: "/tmp/a\"&<>.txt",
          size: 12,
          kind: "file",
        }],
      });
      expect(created.status).toBe(201);
      callId = created.body.call.id;

      await expect.poll(async () => {
        const snapshot = await api("GET", "/api/bots?messages=50");
        const room = snapshot.body.groups.find((candidate: { memberIds: string[] }) =>
          candidate.memberIds.length === 2 &&
          candidate.memberIds.includes(first.id) &&
          candidate.memberIds.includes(second.id)
        );
        return room?.messages.find((message: { sendId?: string }) =>
          message.sendId?.startsWith(`calendar_${callId}_`)
        )?.text;
      }, { timeout: 5_000 }).toBe(
        '@everyone Review the launch plan.\n\n<attached-file path="/tmp/a&quot;&amp;&lt;&gt;.txt" name="Launch brief.txt" />',
      );

      const snapshot = await api("GET", "/api/bots?messages=50");
      const room = snapshot.body.groups.find((candidate: { memberIds: string[] }) =>
        candidate.memberIds.length === 2 &&
        candidate.memberIds.includes(first.id) &&
        candidate.memberIds.includes(second.id)
      );
      expect(room).toMatchObject({ defaultResponder: { kind: "everyone" } });
      roomId = room.id;

      await expect.poll(async () => {
        const refreshed = await api("GET", "/api/bots?messages=50");
        const current = refreshed.body.groups.find((candidate: { id: string }) => candidate.id === roomId);
        return current?.messages
          .filter((message: { from?: { botId?: string } }) => message.from?.botId)
          .map((message: { from: { botId: string } }) => message.from.botId)
          .sort();
      }, { timeout: 5_000 }).toEqual([first.id, second.id].sort());

      const joined = await api("POST", `/api/calendar-calls/${callId}/room`, {});
      expect(joined.status).toBe(200);
      expect(joined.body.group.id).toBe(roomId);
      expect(room.messages.filter((message: { sendId?: string }) =>
        message.sendId?.startsWith(`calendar_${callId}_`)
      )).toHaveLength(1);
    } finally {
      if (callId) await api("DELETE", `/api/calendar-calls/${callId}`).catch(() => undefined);
      if (roomId) {
        await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      }
      await api("DELETE", `/api/bots/${first.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${second.id}`).catch(() => undefined);
    }
  });
});
