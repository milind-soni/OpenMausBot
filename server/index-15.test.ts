// Part 15 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SIGN_IN_PROMPT } from "./system-prompt.ts";
import { BASE, api, delayedJsonBody, fakeClaudeDump, home, mintTestCapability, readJsonFileWhenReady, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("bot memory API", () => {
  const workspaceOf = (botId: string) => join(home, ".openmausbot", "workspaces", botId);

  it("lets a bot attach a file it made, and serves it only through that message", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const xlsx = Buffer.from("PK-fake-workbook-bytes");
      writeFileSync(join(workspace, "budget.xlsx"), xlsx);
      writeFileSync(join(workspace, "song.mp3"), "ID3-fake-audio");
      writeFileSync(join(workspace, "page.html"), "<script>alert(1)</script>");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = (body: unknown) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      const attached = await attach({ path: "budget.xlsx", name: "Q3 budget.xlsx" });
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({ ok: true, name: "Q3 budget.xlsx", bytes: xlsx.byteLength });
      expect((await attach({ path: "song.mp3" })).status).toBe(200);

      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const messages = (dump.body.messages as Array<{ id: string; role: string; kind: string; text?: string; attachments?: Array<{ kind: string; path: string; mime: string; name?: string }> }>)
        .filter((message) => message.attachments?.length);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatchObject({
        role: "bot",
        kind: "text",
        attachments: [{
          kind: "file",
          name: "Q3 budget.xlsx",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }],
      });
      expect(messages[1]!.attachments![0]).toMatchObject({ kind: "file", name: "song.mp3", mime: "audio/mpeg" });

      const serve = (messageId: string, path: string) => fetch(`${BASE}/api/threads/${bot.threadId}/messages/${messageId}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const first = messages[0]!;
      const served = await serve(first.id, first.attachments![0]!.path);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      expect(served.headers.get("content-disposition")).toContain("Q3 budget.xlsx");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(xlsx);
      const audio = await serve(messages[1]!.id, messages[1]!.attachments![0]!.path);
      expect(audio.status).toBe(200);
      expect(audio.headers.get("content-type")).toBe("audio/mpeg");

      expect((await serve(messages[1]!.id, first.attachments![0]!.path)).status).toBe(403);
      expect((await serve(first.id, join(workspace, "budget.xlsx"))).status).toBe(403);

      const missing = await attach({ path: "/home/cua/workspace/none.pdf" });
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as { error: string }).error).toContain("/home/cua/workspace");
      const unsupported = await attach({ path: "page.html" });
      expect(unsupported.status).toBe(415);
      expect(((await unsupported.json()) as { error: string }).error).toContain("Supported:");
      expect((await attach({ path: "" })).status).toBe(400);
      expect((await attach({ path: join(home, "outside.pdf") })).status).toBeGreaterThanOrEqual(403);

      // A link inside the roots: a junction on Windows (no privilege needed), a symlink elsewhere.
      mkdirSync(join(home, "outside-dir"), { recursive: true });
      writeFileSync(join(home, "outside.pdf"), "%PDF-outside");
      writeFileSync(join(home, "outside-dir", "secret.pdf"), "%PDF-secret");
      expect((await attach({ path: "../../../outside.pdf" })).status).toBeGreaterThanOrEqual(403);
      symlinkSync(join(home, "outside-dir"), join(workspace, "escape"), "junction");
      expect(readFileSync(join(workspace, "escape", "secret.pdf"), "utf8")).toBe("%PDF-secret");
      expect((await attach({ path: "escape/secret.pdf" })).status).toBeGreaterThanOrEqual(403);
      const afterRefusals = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      expect((afterRefusals.body.messages as Array<{ attachments?: unknown[] }>).filter((message) => message.attachments?.length)).toHaveLength(2);

      const exec = await fetch(`${BASE}/api/internal/vm-exec`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "ls" }),
      });
      expect(exec.status).toBe(409);
      expect(await exec.json()).toMatchObject({ code: "no_vm_for_turn", error: expect.stringContaining("no Local VM or Self-hosted VPS desktop") });

      for (let count = 2; count < 10; count += 1) expect((await attach({ path: "song.mp3" })).status).toBe(200);
      const flooded = await attach({ path: "song.mp3" });
      expect(flooded.status).toBe(429);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lets a bot send an archive, served only as a download", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const tarball = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
      writeFileSync(join(workspace, "Site.TAR.GZ"), tarball);
      writeFileSync(join(workspace, "bundle.cab"), "MSCF");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = (body: unknown) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      const attached = await attach({ path: "Site.TAR.GZ" });
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({ ok: true, name: "Site.TAR.gz", bytes: tarball.byteLength });
      expect((await attach({ path: "bundle.cab" })).status).toBe(415);

      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const [message] = (dump.body.messages as Array<{ id: string; attachments?: Array<{ kind: string; path: string; mime: string; name?: string }> }>)
        .filter((entry) => entry.attachments?.length);
      expect(message!.attachments).toEqual([expect.objectContaining({ kind: "file", name: "Site.TAR.gz", mime: "application/gzip" })]);

      const served = await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${message!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: message!.attachments![0]!.path }),
      });
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/gzip");
      expect(served.headers.get("content-disposition")).toMatch(/^attachment; filename="Site\.TAR\.gz"/);
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(tarball);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("delivers a file a host engine's turn saved outside its folders by copy, and nothing else from there", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const attachWith = (token: string, path: string) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      // A real turn has made its folders before the engine starts.
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      const designs = join(home, "Desktop", "designs", "2026-10-08_News");
      mkdirSync(designs, { recursive: true });
      const old = join(designs, "last-week.jpg");
      writeFileSync(old, "jpeg-old");
      utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
      // Full access may send any readable file; below it, only a file saved this turn.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);

      const plain = await mintTestCapability(BASE, bot.id, bot.threadId);
      writeFileSync(join(designs, "PREVIEW.jpg"), "jpeg-new");
      expect((await attachWith(plain, join(designs, "PREVIEW.jpg"))).status).toBe(403);

      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      writeFileSync(join(designs, "PREVIEW.jpg"), "jpeg-this-turn");
      const attached = await attachWith(token, join(designs, "PREVIEW.jpg"));
      expect(attached.status).toBe(200);
      const old403 = await attachWith(token, old);
      expect(old403.status).toBe(403);
      expect(((await old403.json()) as { error: string }).error).toContain("not saved during this turn");
      expect((await attachWith(token, designs)).status).toBe(400);

      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const delivered = (dump.body.messages as Array<{ id: string; attachments?: Array<{ path: string }> }>)
        .filter((message) => message.attachments?.length);
      expect(delivered).toHaveLength(1);
      const copy = delivered[0]!.attachments![0]!.path;
      expect(readFileSync(join(designs, "PREVIEW.jpg"), "utf8")).toBe("jpeg-this-turn");
      const served = await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${delivered[0]!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: copy }),
      });
      expect(served.status).toBe(200);
      expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("jpeg-this-turn");
      expect((await fetch(`${BASE}/api/threads/${bot.threadId}/messages/${delivered[0]!.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: join(designs, "PREVIEW.jpg") }),
      })).status).toBe(403);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("delivers any readable file at Full access on a self-hosted install, and only there", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const attachWith = (token: string, path: string) => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      const shared = join(home, "Team", "Shared");
      mkdirSync(shared, { recursive: true });
      const old = join(shared, "report.pdf");
      writeFileSync(old, "%PDF-shared");
      utimesSync(old, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
      writeFileSync(join(shared, ".env"), "TOKEN=x");

      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
      const asking = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      expect((await attachWith(asking, old)).status).toBe(403);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" })).status).toBe(200);
      const hosted = await mintTestCapability(BASE, bot.id, bot.threadId);
      expect((await attachWith(hosted, old)).status).toBe(403);
      const full = await mintTestCapability(BASE, bot.id, bot.threadId, { deliversSavedFiles: true });
      expect((await attachWith(full, old)).status).toBe(200);
      expect((await attachWith(full, join(shared, ".env"))).status).toBe(403);
      expect(readFileSync(old, "utf8")).toBe("%PDF-shared");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps a turn to its attachment limit when the calls arrive at the same time", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "song.mp3"), "ID3-fake-audio");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attach = () => fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "song.mp3" }),
      });
      const statuses = (await Promise.all(Array.from({ length: 16 }, attach))).map((response) => response.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(10);
      expect(statuses.filter((status) => status === 429)).toHaveLength(6);
      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      expect((dump.body.messages as Array<{ attachments?: unknown[] }>).filter((message) => message.attachments?.length)).toHaveLength(10);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("serves an image the bot attached through its message, and only that message's own attachments", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      const workspace = workspaceOf(bot.id);
      mkdirSync(workspace, { recursive: true });
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("chart-pixels")]);
      writeFileSync(join(workspace, "chart.png"), png);
      writeFileSync(join(workspace, "notes.txt"), "not an attachment of that message");
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const attached = await fetch(`${BASE}/api/internal/attach-file`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "chart.png" }),
      });
      expect(attached.status).toBe(200);
      const dump = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
      const message = (dump.body.messages as Array<{ id: string; attachments?: Array<{ kind: string; path: string; mime: string }> }>)
        .find((candidate) => candidate.attachments?.length)!;
      const image = message.attachments![0]!;
      expect(image).toMatchObject({ kind: "image", mime: "image/png" });

      const serve = (path: string) => fetch(`${BASE}/api/threads/${bot.threadId}/messages/${message.id}/file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const served = await serve(image.path);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await served.arrayBuffer())).toEqual(png);
      expect((await serve(join(workspace, "chart.png"))).status).toBe(403);
      expect((await serve(join(workspace, "notes.txt"))).status).toBe(403);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells a room when a bot recalls from its private chat, once per source thread", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Ops", memberIds: [bot.id] })).body.group;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const privateThreadId = bot.threadId as string;
      const roomThreadId = room.threadId as string;

      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "The pricing page audit found three broken links",
      })).status).toBe(202);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      const searchFrom = async (fromThreadId: string, q = "audit broken links") =>
        fetch(
          `${BASE}/api/internal/session-search?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(fromThreadId)}&q=${encodeURIComponent(q)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, fromThreadId)}` } },
        );
      const roomActivity = async () => {
        const dump = await api("GET", `/api/threads/${roomThreadId}/export?format=json`);
        const messages = (dump.body.messages ?? []) as Array<{ kind?: string; tool?: { name?: string } }>;
        return messages.filter((message) => message.kind === "activity" && /recalled/.test(message.tool?.name ?? ""));
      };

      const first = await searchFrom(roomThreadId);
      expect(first.status).toBe(200);
      const firstHits = ((await first.json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(firstHits).toHaveLength(1);
      expect(firstHits[0]).toMatchObject({ threadId: privateThreadId, current: false, crossed: true });

      const announced = await roomActivity();
      expect(announced).toHaveLength(1);
      expect(announced[0]!.tool?.name).toContain("recalled 1 message from its private chat with you");

      expect((await searchFrom(roomThreadId)).status).toBe(200);
      expect(await roomActivity()).toHaveLength(1);

      const read = await fetch(
        `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(roomThreadId)}&threadId=${encodeURIComponent(privateThreadId)}&messageId=${encodeURIComponent(String(firstHits[0]!.messageId))}`,
        { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, roomThreadId)}` } },
      );
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ crossed: true });
      expect(await roomActivity()).toHaveLength(1);

      const own = await searchFrom(privateThreadId);
      expect(own.status).toBe(200);
      const ownHits = ((await own.json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(ownHits[0]).toMatchObject({ current: true, crossed: false });
      expect(await roomActivity()).toHaveLength(1);

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "The deploy checklist was signed off" })).status).toBe(202);
      await api("POST", `/api/groups/${room.id}/interrupt`, {});
      const roomHits = ((await (await searchFrom(privateThreadId, "deploy checklist signed")).json()) as { hits: Array<Record<string, unknown>> }).hits;
      expect(roomHits[0]).toMatchObject({ threadId: roomThreadId, room: "Ops" });
      const roomRead = await fetch(
        `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(privateThreadId)}&threadId=${encodeURIComponent(roomThreadId)}&messageId=${encodeURIComponent(String(roomHits[0]!.messageId))}`,
        { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, privateThreadId)}` } },
      );
      expect(roomRead.status).toBe(200);
      expect(await roomRead.json()).toMatchObject({ text: "The deploy checklist was signed off", crossed: false });

      const otherRoom = (await api("POST", "/api/groups", { name: "Launch", memberIds: [bot.id] })).body.group;
      try {
        const otherThreadId = otherRoom.threadId as string;
        const fromOther = ((await (await searchFrom(otherThreadId, "deploy checklist signed")).json()) as { hits: Array<Record<string, unknown>> }).hits;
        expect(fromOther[0]).toMatchObject({ threadId: roomThreadId, crossed: false });
        const across = await fetch(
          `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(otherThreadId)}&threadId=${encodeURIComponent(roomThreadId)}&messageId=${encodeURIComponent(String(fromOther[0]!.messageId))}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, otherThreadId)}` } },
        );
        expect(across.status).toBe(200);
        expect(await across.json()).toMatchObject({ crossed: false });
        const otherDump = await api("GET", `/api/threads/${otherThreadId}/export?format=json`);
        expect(((otherDump.body.messages ?? []) as Array<{ kind?: string; tool?: { name?: string } }>)
          .filter((message) => message.kind === "activity" && /recalled/.test(message.tool?.name ?? ""))).toEqual([]);
      } finally {
        await api("DELETE", `/api/groups/${otherRoom.id}`);
      }
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("session_search recalls the bot's own earlier task from a later one, and only its own", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const other = (await api("POST", "/api/bots", {})).body.bot;
    try {
      for (const b of [bot, other]) {
        expect((await api("PATCH", `/api/bots/${b.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      const firstThreadId = bot.threadId;

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "The site audit found three broken links on the pricing page",
      })).status).toBe(202);
      const dump = await readJsonFileWhenReady<{
        systemPrompt?: string;
        mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
      }>(fakeClaudeDump);
      expect(dump.systemPrompt ?? "").toContain("session_search");
      // A capability is bound to one bot and thread, minted per turn: each search mints its own.
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      expect((await api("POST", `/api/bots/${other.id}/messages`, {
        text: "my own audit found broken links as well",
      })).status).toBe(202);
      await api("POST", `/api/bots/${other.id}/interrupt`);

      const next = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Follow-up" });
      expect(next.status).toBe(201);
      const laterThreadId = next.body.task.threadId as string;
      const search = async (q: string, fromThreadId = laterThreadId, fromBotId = bot.id) =>
        fetch(
          `${BASE}/api/internal/session-search?fromBotId=${encodeURIComponent(fromBotId)}&fromThreadId=${encodeURIComponent(fromThreadId)}&q=${encodeURIComponent(q)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );

      const found = await search("audit broken links");
      expect(found.status).toBe(200);
      const { hits } = (await found.json()) as { hits: Array<Record<string, unknown>> };
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ threadId: firstThreadId, role: "user", current: false });
      expect(String(hits[0]!.snippet)).toContain("[broken] [links]");
      expect(hits[0]!.task).toBeTypeOf("string");

      const theirs = (await (await search("audit broken links", other.threadId, other.id)).json()) as { hits: Array<{ threadId: string; messageId: string }> };
      expect(theirs.hits.map((hit) => hit.threadId)).toEqual([other.threadId]);

      const read = async (threadId: string, messageId: string, fromBotId = bot.id, fromThreadId = laterThreadId) =>
        fetch(
          `${BASE}/api/internal/session-read?fromBotId=${encodeURIComponent(fromBotId)}&fromThreadId=${encodeURIComponent(fromThreadId)}&threadId=${encodeURIComponent(threadId)}&messageId=${encodeURIComponent(messageId)}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );
      const whole = await read(firstThreadId, String(hits[0]!.messageId));
      expect(whole.status).toBe(200);
      expect(await whole.json()).toMatchObject({
        threadId: firstThreadId,
        role: "user",
        text: "The site audit found three broken links on the pricing page",
      });
      expect((await read(other.threadId, theirs.hits[0]!.messageId)).status).toBe(404);
      expect((await read(firstThreadId, "")).status).toBe(400);

      expect((await search("audit", other.threadId)).status).toBe(403);
      expect((await search("")).status).toBe(400);
      expect((await fetch(`${BASE}/api/internal/session-search?fromBotId=${bot.id}&q=audit`)).status).toBe(401);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${other.id}`);
    }
  });

  it("tells the desktop whether to hold the computer awake for a routine due within the hour", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let routineId: string | null = null;
    try {
      const idle = await api("GET", "/api/routines/wake");
      expect(idle.status).toBe(200);
      expect(typeof idle.body.hold).toBe("boolean");
      const at = Date.now() + 10 * 60_000;
      const created = await api("POST", "/api/routines", {
        name: "Inbox digest", prompt: "Summarise the inbox", botId: bot.id,
        schedule: { type: "once", at },
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id as string;
      const soon = await api("GET", "/api/routines/wake");
      expect(soon.body).toEqual({ hold: true, reason: "due", at });
    } finally {
      if (routineId) await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("marks every unseen routine failure seen through one client endpoint", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let missedRoutineId: string | null = null;
    let failingRoutineId: string | null = null;
    const mine = (snapshot: { runs: Array<{ id: string; routineId: string; status: string; seenAt?: number }> }, id: string | null) =>
      id ? snapshot.runs.filter((run) => run.routineId === id) : [];
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      const missed = await api("POST", "/api/routines", {
        name: "Long-stale digest", prompt: "Summarise the week", botId: bot.id,
        schedule: { type: "once", at: Date.now() - 13 * 3_600_000 },
      });
      expect(missed.status).toBe(201);
      missedRoutineId = missed.body.routine.id as string;
      const failing = await api("POST", "/api/routines", {
        name: "Doomed brief", prompt: "Try the work", botId: bot.id,
        schedule: { type: "once", at: Date.now() + 3_600_000 },
      });
      expect(failing.status).toBe(201);
      failingRoutineId = failing.body.routine.id as string;
      expect((await api("POST", `/api/routines/${failingRoutineId}/run`)).status).toBe(201);

      await expect.poll(async () => {
        const snapshot = (await api("GET", "/api/routines")).body;
        return [mine(snapshot, missedRoutineId).some((run) => run.status === "missed"),
          mine(snapshot, failingRoutineId).some((run) => run.status === "failed")];
      }, { timeout: 20_000 }).toEqual([true, true]);

      const sweep = await api("POST", "/api/routine-runs/seen-all");
      expect(sweep.status).toBe(200);
      const stampedIds = new Set<string>();
      for (const run of sweep.body.runs as Array<{ id: string; routineId: string; seenAt?: number }>) {
        if ([missedRoutineId, failingRoutineId].includes(run.routineId)) {
          stampedIds.add(run.id);
          expect(run.seenAt).toBeTypeOf("number");
        }
      }
      const snapshot = (await api("GET", "/api/routines")).body;
      const problems = [...mine(snapshot, missedRoutineId), ...mine(snapshot, failingRoutineId)]
        .filter((run) => ["failed", "missed"].includes(run.status));
      expect(problems).toHaveLength(2);
      for (const run of problems) expect(stampedIds.has(run.id)).toBe(true);

      const again = await api("POST", "/api/routine-runs/seen-all");
      expect(again.status).toBe(200);
      expect((again.body.runs as Array<{ id: string }>).filter((run) => stampedIds.has(run.id))).toEqual([]);
    } finally {
      if (missedRoutineId) await api("DELETE", `/api/routines/${missedRoutineId}`).catch(() => undefined);
      if (failingRoutineId) await api("DELETE", `/api/routines/${failingRoutineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("session_search by time lists the bot's recent messages, its rooms included, and only its own", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const other = (await api("POST", "/api/bots", {})).body.bot;
    let groupId: string | null = null;
    try {
      for (const b of [bot, other]) {
        expect((await api("PATCH", `/api/bots/${b.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Please reconcile the September invoices" })).status).toBe(202);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      expect((await api("POST", `/api/bots/${other.id}/messages`, { text: "Not this bot's business" })).status).toBe(202);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      // mentions-only: the room line is stored without starting a turn
      const created = await api("POST", "/api/groups", {
        name: "Standup", memberIds: [bot.id, other.id],
        setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
      });
      expect(created.status).toBe(201);
      groupId = created.body.group.id as string;
      const roomThreadId = created.body.group.threadId as string;
      expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "Standup: what did everyone do yesterday?" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.some((candidate: { id: string; busy?: boolean }) => [bot.id, other.id].includes(candidate.id) && candidate.busy);
      }, { timeout: 5_000 }).toBe(false);

      const search = async (params: Record<string, string>, fromBotId = bot.id, fromThreadId = bot.threadId) =>
        fetch(
          `${BASE}/api/internal/session-search?${new URLSearchParams({ fromBotId, fromThreadId, ...params })}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, fromBotId, fromThreadId)}` } },
        );

      const recent = await search({ since: "1d" });
      expect(recent.status).toBe(200);
      const { hits } = (await recent.json()) as { hits: Array<Record<string, unknown>> };
      const texts = hits.map((hit) => String(hit.snippet));
      expect(texts.some((text) => text.includes("Standup: what did everyone do yesterday?"))).toBe(true);
      expect(texts.some((text) => text.includes("Please reconcile the September invoices"))).toBe(true);
      expect(texts.some((text) => text.includes("Not this bot's business"))).toBe(false);
      const roomHit = hits.find((hit) => hit.threadId === roomThreadId)!;
      expect(roomHit).toMatchObject({ room: "Standup", crossed: false, current: false });
      expect(hits.find((hit) => hit.threadId === bot.threadId)).toMatchObject({ current: true });
      for (let index = 1; index < hits.length; index += 1) expect(Number(hits[index - 1]!.at)).toBeGreaterThanOrEqual(Number(hits[index]!.at));

      const worded = (await (await search({ q: "reconcile invoices", since: "1d" })).json()) as { hits: Array<{ threadId: string }> };
      expect(worded.hits.map((hit) => hit.threadId)).toEqual([bot.threadId]);
      const future = (await (await search({ since: String(Date.now() + 60_000) })).json()) as { hits: unknown[] };
      expect(future.hits).toEqual([]);

      const oneDay = (await (await search({ since: "today", until: "today" })).json()) as { hits: Array<{ snippet: string }> };
      expect(oneDay.hits.map((hit) => String(hit.snippet)).some((text) => text.includes("Please reconcile the September invoices"))).toBe(true);

      const fromRoom = (await (await search({ since: "1d" }, bot.id, roomThreadId)).json()) as { hits: Array<Record<string, unknown>> };
      expect(fromRoom.hits.find((hit) => hit.threadId === bot.threadId)).toMatchObject({ crossed: true });
      expect(fromRoom.hits.find((hit) => hit.threadId === roomThreadId)).toMatchObject({ crossed: false, current: true });

      expect((await search({ since: "soon" })).status).toBe(400);
      expect((await search({ q: "x", until: "later" })).status).toBe(400);
      expect((await search({})).status).toBe(400);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("POST", `/api/bots/${other.id}/interrupt`);
      if (groupId) await api("DELETE", `/api/groups/${groupId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", `/api/bots/${other.id}`);
    }
  });

  it("session_search keeps a folder-backed conversation's context inside its folder", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const erp = (await api("POST", `/api/bots/${bot.id}/projects`, { name: "ERP" })).body.project as { id: string };
      const personal = (await api("POST", `/api/bots/${bot.id}/projects`, { name: "Personal" })).body.project as { id: string };
      const erpTask = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "ERP frontend", projectId: erp.id, select: false })).body.task as { threadId: string };
      const personalTask = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Dentist", projectId: personal.id, select: false })).body.task as { threadId: string };
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: erpTask.threadId, text: "The ERP pricing audit found three broken links" })).status).toBe(202);
      await expect.poll(async () => ((await api("GET", `/api/threads/${erpTask.threadId}/messages`)).body.messages as Array<{ text?: string }>).some((row) => row.text === "The ERP pricing audit found three broken links"), { timeout: 5_000 }).toBe(true);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: personalTask.threadId, text: "Book the personal dentist appointment" })).status).toBe(202);
      await expect.poll(async () => ((await api("GET", `/api/threads/${personalTask.threadId}/messages`)).body.messages as Array<{ text?: string }>).some((row) => row.text === "Book the personal dentist appointment"), { timeout: 5_000 }).toBe(true);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      const search = async (threadId: string, params: Record<string, string>) => {
        const response = await fetch(
          `${BASE}/api/internal/session-search?${new URLSearchParams({ fromBotId: bot.id, fromThreadId: threadId, ...params })}`,
          { headers: { authorization: `Bearer ${await mintTestCapability(BASE, bot.id, threadId)}` } },
        );
        expect(response.status).toBe(200);
        return await response.json() as { hits?: Array<{ threadId: string }>; threads?: Array<{ threadId: string }> };
      };

      const inErp = await search(erpTask.threadId, { since: "1d" });
      expect(inErp.hits?.map((hit) => hit.threadId)).toEqual([erpTask.threadId]);
      expect((await search(erpTask.threadId, { q: "dentist", scope: "threads" })).threads).toEqual([]);
      expect((await search(bot.threadId, { q: "dentist", scope: "threads" })).threads?.map((thread) => thread.threadId)).toEqual([personalTask.threadId]);
      const unfiled = await search(bot.threadId, { since: "1d" });
      expect(unfiled.hits?.map((hit) => hit.threadId)).toEqual(expect.arrayContaining([erpTask.threadId, personalTask.threadId]));
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("reads empty memory for a fresh bot and 404s a bot that does not exist", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const fresh = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toMatchObject({ text: "", truncated: false, topics: [], logs: [] });
      expect((await api("GET", "/api/bots/does-not-exist/memory")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("round-trips a MEMORY.md edit and rejects non-string or oversized text", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const saved = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- prefers pnpm\n" });
      expect(saved.status).toBe(200);
      expect(saved.body.truncated).toBe(false);
      const read = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(read.body.text).toBe("# Memory\n- prefers pnpm\n");
      expect(readFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "utf8")).toContain("prefers pnpm");

      expect((await api("PUT", `/api/bots/${bot.id}/memory`, { text: 7 })).status).toBe(400);
      expect((await api("PUT", `/api/bots/${bot.id}/memory`, {})).status).toBe(400);
      const big = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "x".repeat(256 * 1024 + 1) });
      expect(big.status).toBe(400);
      expect(big.body.error).toContain("256KB");
      expect((await api("GET", `/api/bots/${bot.id}/memory`)).body.text).toBe("# Memory\n- prefers pnpm\n");
      expect((await api("PUT", "/api/bots/does-not-exist/memory", { text: "x" })).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lists memory/ topic files", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const memDir = join(workspaceOf(bot.id), "memory");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "deploys.md"), "- deploy = pnpm ship\n");
      writeFileSync(join(memDir, "my notes.md"), "spaced");
      writeFileSync(join(memDir, "notes.txt"), "not a topic");
      const listed = await api("GET", `/api/bots/${bot.id}/memory`);
      // newest first, but both were written in the same instant: compare as a set
      expect(listed.body.topics.map((t: { name: string; bytes: number }) => [t.name, t.bytes]).sort()).toEqual([
        ["deploys.md", 21],
        ["my notes.md", 6],
      ]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  const soulFileOf = (botId: string) => join(home, ".openmausbot", "bots", botId, "SOUL.md");

  it("round-trips soul through both PATCH routes and mirrors it to SOUL.md", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect(bot.soul).toBe("");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("");

      const broad = await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      expect(broad.status).toBe(200);
      expect(broad.body.bot.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      const paired = await api("PATCH", `/api/bots/${bot.id}/profile`, { soul: "Be kind." });
      expect(paired.status).toBe(200);
      expect(paired.body.bot.soul).toBe("Be kind.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be kind.");

      const over = await api("PATCH", `/api/bots/${bot.id}`, { soul: "x".repeat(24_001) });
      expect(over).toEqual({ status: 400, body: { error: "standing instructions must be at most 24000 bytes" } });
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
    expect(existsSync(join(home, ".openmausbot", "bots", bot.id))).toBe(false);
  });

  it("keeps mixed-request runtime revocations effective when profile persistence fails", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Mixed profile safety" })).body.bot;
    const botsFile = join(home, ".openmausbot", "bots.json");
    let saved: string | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { soul: "old", browser: true, browserProfile: "guest" })).status).toBe(200);
      saved = readFileSync(botsFile, "utf8");
      rmSync(botsFile);
      mkdirSync(botsFile);
      const failed = await api("PATCH", `/api/bots/${bot.id}`, { soul: "new", browser: false, browserProfile: null });
      expect(failed.status).toBe(500);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: any) => candidate.id === bot.id);
      expect(current.browser).toBe(false);
      expect(current.browserProfile).toBeUndefined();
      expect(current.soul).toBe("old");
      expect(current.soulHash).toBe(createHash("sha256").update("old").digest("hex"));
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("old");
    } finally {
      if (saved !== undefined) {
        rmSync(botsFile, { recursive: true, force: true });
        writeFileSync(botsFile, saved);
      }
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("reads the soul with its file path, and reports, applies, or discards drift", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      const clean = await api("GET", `/api/bots/${bot.id}/soul`);
      expect(clean.status).toBe(200);
      expect(clean.body).toEqual({
        soul: "Be brief.",
        revision: expect.any(String),
        bytes: 9,
        limit: 24_000,
        file: soulFileOf(bot.id),
        drift: false,
      });
      expect((await api("POST", `/api/bots/${bot.id}/soul/apply-file`)).status).toBe(409);

      writeFileSync(soulFileOf(bot.id), "Be verbose.");
      const drifted = await api("GET", `/api/bots/${bot.id}/soul`);
      expect(drifted.body.drift).toBe(true);
      expect(drifted.body.fileText).toBe("Be verbose.");
      expect(drifted.body.soul).toBe("Be brief.");

      const discarded = await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: drifted.body.fileText, expectedRevision: drifted.body.revision });
      expect(discarded.status).toBe(200);
      expect(discarded.body.bot.soul).toBe("Be brief.");
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("Be brief.");

      writeFileSync(soulFileOf(bot.id), "Be thorough.");
      const reviewed = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      const applied = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: reviewed.fileText, expectedRevision: reviewed.revision });
      expect(applied.status).toBe(200);
      expect(applied.body.bot.soul).toBe("Be thorough.");
      expect(applied.body.bot.soulDrift).toBe(false);
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).body.drift).toBe(false);
      const historyAfterApply = await api("GET", `/api/bots/${bot.id}/history`);
      expect(historyAfterApply.body.rows).toContainEqual(
        expect.objectContaining({ field: "soul", actor: "file", via: "ui" }),
      );

      const current = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      writeFileSync(soulFileOf(bot.id), "x".repeat(24_001));
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).status).toBe(400);
      expect((await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "x".repeat(24_001), expectedRevision: current.revision })).status).toBe(400);
      expect((await api("GET", "/api/bots/does-not-exist/soul")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("apply-file refuses to apply text the client did not actually see", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      writeFileSync(soulFileOf(bot.id), "A");
      const seen = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      expect(seen.fileText).toBe("A");

      writeFileSync(soulFileOf(bot.id), "B");
      const stale = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "A", expectedRevision: seen.revision });
      expect(stale.status).toBe(409);
      expect(stale.body.error).toBe("SOUL.md changed since you read it; reload and look again");
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).body.soul).toBe("Be brief.");

      const fresh = await api("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: "B", expectedRevision: seen.revision });
      expect(fresh.status).toBe(200);
      expect(fresh.body.bot.soul).toBe("B");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("pins rollback to a unique row and refuses stale or bodyless undo", async () => {
    const bot = (await api("POST", "/api/bots", { name: "History safety" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "one" });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "two" });
      const seen = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const first = seen.rows.find((row: any) => row.field === "soul");
      expect(first.id).toEqual(expect.any(String));
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "three" });
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: first.id, expectedRevision: seen.revision })).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/history/rollback`, { at: first.at })).status).toBe(409);
      const current = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const restored = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: first.id, expectedRevision: current.revision });
      expect(restored.status).toBe(200);
      expect(restored.body.bot.soul).toBe("one");
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("lists instruction changes in the Changes list's shape, and its Undo puts the old text back", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Soul changes" })).body.bot;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief.\nUse metric units." });
      const list = (await api("GET", `/api/bots/${bot.id}/history?view=changes`)).body;
      expect(list.rows.map((row: any) => [row.path, row.actor, row.via, row.added, row.removed])).toEqual([["SOUL.md", "person", "api", 1, 0], ["SOUL.md", "person", "api", 1, 0]]);
      expect(list.rows[0].diff).toContain("+Use metric units.");
      const undone = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: list.rows[0].id, expectedRevision: list.revision });
      expect(undone.body.bot.soul).toBe("Be brief.");
      expect((await api("GET", `/api/bots/${bot.id}/history?view=changes`)).body.rows[0]).toMatchObject({ via: "revert", removed: 1, canRevert: true });
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("puts rules for every bot ahead of a bot's own instructions, counted in what it loads every turn", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Rules reader" })).body.bot;
    try {
      expect((await api("PUT", "/api/config", { everyBotRules: "Answer in British English." })).body.everyBotRules).toBe("Answer in British English.");
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Be brief." });
      const preview = (await api("GET", `/api/bots/${bot.id}/system-prompt`)).body;
      const ids = preview.sections.map((section: any) => section.id);
      expect(ids.indexOf("every-bot-rules")).toBe(ids.indexOf("soul") - 1);
      expect(preview.sections.find((section: any) => section.id === "every-bot-rules").text).toContain("Answer in British English.");
      expect(preview.totalBytes).toBe(preview.sections.reduce((n: number, section: any) => n + section.bytes, 0));
      expect(preview.heavy).toBe(false);
    } finally {
      await api("PUT", "/api/config", { everyBotRules: "" });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses redacted history restores without changing SOUL and still restores exact safe text", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Redacted history" })).body.bot;
    const file = join(home, ".openmausbot", "bots", bot.id, "history.ndjson");
    const exact = "  Be brief.\n\nKeep this whitespace.  \n";
    const current = "Current instructions.";
    try {
      for (const soul of [exact, "Use sk-ant-api03-SECRETSECRETSECRETSECRET privately.", current]) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { soul })).status).toBe(200);
      }
      const history = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const unsafe = history.rows[0];
      expect(unsafe).toMatchObject({ field: "soul", canRestore: false });
      expect(unsafe.before).toBeUndefined();
      expect(unsafe.restoreUnavailableReason).toMatch(/redacted.*cannot be restored/);
      const full = (await api("GET", `/api/bots/${bot.id}/history?full=1`)).body;
      expect(JSON.stringify(full)).not.toContain("SECRETSECRET");
      expect(readFileSync(file, "utf8")).not.toContain("SECRETSECRET");
      const safe = full.rows.find((row: any) => row.before === exact);
      expect(safe.canRestore).toBe(true);

      // Logs written before eligibility metadata existed must also fail safe.
      writeFileSync(file, JSON.stringify({ at: 1, actor: "user", field: "soul", before: "Use «redacted 40 chars».", after: current }) + "\n", { flag: "a" });
      const legacyHistory = (await api("GET", `/api/bots/${bot.id}/history`)).body;
      const legacy = legacyHistory.rows[0];
      expect(legacy.canRestore).toBe(false);
      for (const row of [unsafe, legacy]) {
        const rejected = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: row.id, expectedRevision: history.revision });
        expect(rejected.status).toBe(400);
        expect(rejected.body.error).toMatch(/redacted.*cannot be restored/);
        const unchanged = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
        expect(unchanged.soul).toBe(current);
        expect(unchanged.revision).toBe(history.revision);
        expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe(current);
      }
      const restored = await api("POST", `/api/bots/${bot.id}/history/rollback`, { id: safe.id, expectedRevision: history.revision });
      expect(restored.status).toBe(200);
      expect(restored.body.bot.soul).toBe(exact);
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe(exact);
    } finally { await api("DELETE", `/api/bots/${bot.id}`); }
  });

  it("guards file actions against new profile/file edits and reports unreadable mirrors", async () => {
    const bot = (await api("POST", "/api/bots", { name: "File safety" })).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "canonical" });
      writeFileSync(soulFileOf(bot.id), "reviewed");
      const seen = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      held = await delayedJsonBody("POST", `/api/bots/${bot.id}/soul/apply-file`, { fileText: seen.fileText, expectedRevision: seen.revision });
      await api("PATCH", `/api/bots/${bot.id}`, { soul: "new canonical" });
      expect((await held.finish()).status).toBe(409);
      writeFileSync(soulFileOf(bot.id), "reviewed again");
      const next = (await api("GET", `/api/bots/${bot.id}/soul`)).body;
      writeFileSync(soulFileOf(bot.id), "unseen edit");
      expect((await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: next.fileText, expectedRevision: next.revision })).status).toBe(409);
      expect(readFileSync(soulFileOf(bot.id), "utf8")).toBe("unseen edit");
      rmSync(soulFileOf(bot.id));
      mkdirSync(soulFileOf(bot.id));
      expect((await api("GET", `/api/bots/${bot.id}/soul`)).status).toBe(500);
      expect((await api("POST", `/api/bots/${bot.id}/soul/discard-file`, { fileText: "unseen edit", expectedRevision: next.revision })).status).toBe(500);
    } finally {
      held?.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("previews the system prompt the model will see, section by section", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker", description: "Files bugs." })).body.bot;
    try {
      const before = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(before.status).toBe(200);
      expect(before.body.sections[0]).toEqual({
        id: "persona",
        label: "Identity",
        text: "You are Kiwi, a personal bot in OpenMausBot. Role: Tracker. About: Files bugs.",
        bytes: 78,
      });
      expect(before.body.sections.map((s: { id: string }) => s.id)).not.toContain("soul");
      // A new bot has no memory yet: the preview shows how memory works, and the notes section once there is something in it.
      expect(before.body.sections.map((s: { id: string }) => s.id)).toContain("memory-rules");
      expect(before.body.sections.map((s: { id: string }) => s.id)).not.toContain("cloud-home");
      expect((await api("GET", "/api/config")).body).not.toHaveProperty("cloudHome");
      expect(before.body.totalBytes).toBe(
        before.body.sections.reduce((n: number, s: { bytes: number }) => n + s.bytes, 0),
      );
      expect(before.body.approxTokens).toBe(Math.ceil(before.body.totalBytes / 4));
      expect(typeof before.body.note).toBe("string");

      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Never file noise." });
      const after = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(after.body.sections[1].id).toBe("soul");
      expect(after.body.sections[1].text).toContain("Never file noise.");
      expect(after.body.sections[1].bytes).toBe(Buffer.byteLength(after.body.sections[1].text, "utf8"));
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "vm",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const withComputer = await api("GET", `/api/bots/${bot.id}/system-prompt`);
      expect(withComputer.body.sections.find((section: { id: string }) => section.id === "plan").text).toContain("Local VM is an isolated desktop");
      const computerSection = withComputer.body.sections.find((section: { id: string }) => section.id === "computer");
      expect(computerSection.text).toContain(SIGN_IN_PROMPT);
      expect(computerSection.text).not.toMatch(/never type their (?:credentials|password)/i);
      expect(computerSection.text).not.toContain("At a sign-in, password, MFA, CAPTCHA");
      expect((await api("GET", "/api/bots/does-not-exist/system-prompt")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("builds a plain-language overview from a bot's real settings and history", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Kiwi", title: "Tracker", description: "Files bugs." })).body.bot;
    try {
      // Pin the settings-dependent sentences a fresh record would not guarantee (composio false whatever the connector reports).
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false });

      const fresh = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(fresh.status).toBe(200);
      expect(fresh.body.who.name).toBe("Kiwi");
      expect(fresh.body.wont).toEqual([
        "Has no connected apps.",
        "Can't use a computer.",
        "Won't act on a schedule.",
      ]);
      expect(fresh.body.recent).toEqual([]);

      await api("PATCH", `/api/bots/${bot.id}`, { soul: "Never file noise.\n\nSecond paragraph." });
      const after = await api("GET", `/api/bots/${bot.id}/overview`);
      expect(after.body.who.soulLead).toBe("Never file noise.");
      expect(after.body.recent[0].summary).toMatch(/^soul:/);

      expect((await api("GET", "/api/bots/does-not-exist/overview")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});
