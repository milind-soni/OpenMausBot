// Part 1 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { BASE, FAKE_CLAUDE_CLI, PORT, ROOT, SERVER_DIR, api, asPairedPerson, chiefRoomRequest, claudePrompts, drainSharedServer, expectStoppedTestServerCleanly, home, mintTestCapability, oneShotTextDump, oneShotTextFile, readJsonFileWhenReady, releaseTurn, staticDir, statusWithHeaders, storedTitle, useIndexServer, waitForIsolatedServer } from "./testing/index-fixture.ts";
// The starter bot keeps its Chief role here until the team-goal lead test below moves it (see useIndexServer).
useIndexServer({ starterChief: true });

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("restores a live unanswered provider question after a server restart", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-question-restart-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedDump = join(isolatedHome, "fake-claude-dump.json");
    const isolatedFinishGate = join(isolatedHome, "fake-claude-finish-gate");
    const isolatedPort = await freePortBlock([0, 1]);
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Question restart test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
    }));

    let activeServer: { child: ChildProcess; stderr: () => string } | undefined;
    const startServer = () => {
      let capturedStderr = "";
      const serverChild = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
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
          FAKE_CLAUDE_DUMP: isolatedDump,
          FAKE_CLAUDE_FINISH_GATE: isolatedFinishGate,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      serverChild.stderr!.on("data", (chunk) => (capturedStderr += chunk));
      activeServer = { child: serverChild, stderr: () => capturedStderr };
      return activeServer;
    };
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    let questionSocket: Socket | undefined;
    let providerReply: Record<string, unknown> | undefined;
    let socketBuffer = "";
    let requestId = "";
    let cardId = "";

    try {
      let server = startServer();
      await waitForIsolatedServer(server.child, isolatedPort, server.stderr);
      const created = await isolatedApi("POST", "/api/bots", {
        name: "Restart question holder",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        requireAvailableModel: true,
      });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      requestId = randomUUID();
      expect((await isolatedApi("POST", `/api/bots/${bot.id}/messages`, {
        text: "Ask me one question, then finish without waiting for my answer.",
      })).status).toBe(202);
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=40")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(true);

      const dump = z.object({
        askSocket: z.string(),
      }).parse(await readJsonFileWhenReady(isolatedDump));
      questionSocket = connect(dump.askSocket);
      questionSocket.on("data", (chunk) => {
        socketBuffer += chunk.toString();
        const newline = socketBuffer.indexOf("\n");
        if (newline === -1) return;
        try { providerReply = JSON.parse(socketBuffer.slice(0, newline)) as Record<string, unknown>; } catch {}
      });
      await new Promise<void>((resolve, reject) => {
        questionSocket!.once("connect", resolve);
        questionSocket!.once("error", reject);
      });
      questionSocket.write(JSON.stringify({
        t: "ask",
        kind: "question",
        id: requestId,
        tool: "AskUserQuestion",
        input: { questions: [{ question: "Which file should I update?", options: [{ label: "README" }, { label: "Guide" }] }] },
      }) + "\n");
      await expect.poll(async () => {
        const messages = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
        const message = messages.find((candidate: { card?: { requestId?: string } }) => candidate.card?.requestId === requestId);
        if (message) cardId = message.id;
        return Boolean(message);
      }, { timeout: 5_000 }).toBe(true);
      const opened = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === cardId);
      expect(opened.card).toMatchObject({ requestType: "question", requestId });
      expect(opened.card.answered).toBeUndefined();

      writeFileSync(isolatedFinishGate, "finish");
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      // The turn ended with the question open: Claude gets it back with no answer filled in, never one made up.
      await expect.poll(() => providerReply, { timeout: 5_000 }).toMatchObject({ behavior: "allow", updatedInput: { answers: {} } });
      const settled = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === cardId)?.card;
      expect(settled).toMatchObject({ requestType: "question", requestId });
      expect(settled.answered).toBeUndefined();
      expect(settled.dismissed).toBeUndefined();

      await waitForExit(server.child, { signal: "SIGTERM" });
      expectStoppedTestServerCleanly(server.child, server.stderr());
      activeServer = undefined;
      questionSocket.destroy();
      questionSocket = undefined;

      server = startServer();
      await waitForIsolatedServer(server.child, isolatedPort, server.stderr);
      const restored = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === cardId)?.card;
      expect(restored).toMatchObject({ requestType: "question", requestId });
      expect(restored.answered).toBeUndefined();
      expect(restored.dismissed).toBeUndefined();

      const completionsBeforeSubsequentTurn = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .filter((message: { role?: string; kind?: string; text?: string }) =>
          message.role === "bot" && message.kind === "text" && message.text === "fixture turn completed").length;
      rmSync(isolatedFinishGate, { force: true });
      const laterText = "A later turn while the earlier question is still unanswered.";
      const laterSent = await isolatedApi("POST", `/api/bots/${bot.id}/messages`, { text: laterText });
      expect(laterSent.status).toBe(202);
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(true);
      writeFileSync(isolatedFinishGate, "finish");
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      const afterSubsequentTurn = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
      const laterUserMessage = afterSubsequentTurn.find((message: { id: string }) => message.id === laterSent.body.message.id);
      expect(laterUserMessage).toMatchObject({ role: "user", text: laterText });
      expect(afterSubsequentTurn).toContainEqual(expect.objectContaining({
        role: "bot",
        kind: "text",
        text: "fixture turn completed",
        parentId: laterUserMessage.id,
      }));
      await expect.poll(async () => (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .filter((message: { role?: string; kind?: string; text?: string }) =>
          message.role === "bot" && message.kind === "text" && message.text === "fixture turn completed").length,
      { timeout: 5_000 }).toBe(completionsBeforeSubsequentTurn + 1);
      const afterSubsequentQuestion = afterSubsequentTurn
        .find((message: { id: string }) => message.id === cardId)?.card;
      expect(afterSubsequentQuestion).toMatchObject({ requestType: "question", requestId });
      expect(afterSubsequentQuestion.answered).toBeUndefined();
      expect(afterSubsequentQuestion.dismissed).toBeUndefined();

      const refusedDismiss = await isolatedApi("POST", `/api/bots/${bot.id}/respond`, {
        requestId,
        behavior: "answer",
        dismiss: true,
      });
      expect(refusedDismiss).toMatchObject({
        status: 409,
        body: { error: "answer this question before dismissing it" },
      });
      const afterRefusedDismiss = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === cardId)?.card;
      expect(afterRefusedDismiss).toMatchObject({ requestType: "question", requestId });
      expect(afterRefusedDismiss.answered).toBeUndefined();
      expect(afterRefusedDismiss.dismissed).toBeUndefined();

      const completionsBeforeAnswer = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .filter((message: { role?: string; kind?: string; text?: string }) =>
          message.role === "bot" && message.kind === "text" && message.text === "fixture turn completed").length;
      rmSync(isolatedFinishGate, { force: true });
      const lateAnswer = await isolatedApi("POST", `/api/bots/${bot.id}/respond`, {
        requestId,
        behavior: "answer",
        message: "README",
      });
      expect(lateAnswer).toMatchObject({
        status: 200,
        body: { ok: true, outcome: "answered", late: true },
      });
      expect(lateAnswer.body.queued).toBeUndefined();
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(true);
      await expect.poll(async () => {
        const messages = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
        const question = messages.find((message: { id: string }) => message.id === cardId)?.card;
        const answerMessage = messages.find((message: { role?: string; text?: string; replyToId?: string }) =>
          message.role === "user" && message.text === "README" && message.replyToId === cardId);
        return { question: question && { answered: question.answered, answeredText: question.answeredText, dismissed: question.dismissed }, hasReply: Boolean(answerMessage) };
      }, { timeout: 5_000 }).toEqual({
        question: { answered: "answer", answeredText: "README", dismissed: false },
        hasReply: true,
      });

      writeFileSync(isolatedFinishGate, "finish");
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      await expect.poll(async () => (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .filter((message: { role?: string; kind?: string; text?: string }) =>
          message.role === "bot" && message.kind === "text" && message.text === "fixture turn completed").length,
      { timeout: 5_000 }).toBe(completionsBeforeAnswer + 1);
      const afterAnsweredTurn = (await isolatedApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === cardId)?.card;
      expect(afterAnsweredTurn).toMatchObject({ answered: "answer", answeredText: "README", dismissed: false });
    } finally {
      writeFileSync(isolatedFinishGate, "finish");
      questionSocket?.destroy();
      try {
        if (activeServer) {
          await waitForExit(activeServer.child, { signal: "SIGTERM" });
          expectStoppedTestServerCleanly(activeServer.child, activeServer.stderr());
        }
      } finally {
        await removeTempDir(isolatedHome);
      }
    }
  }, 30_000);

  it("reconciles durable working goal cards with scheduler truth after a restart", async () => {
    const state = await api("GET", "/api/bots?messages=30");
    const room = state.body.groups.find(
      (candidate: { id: string }) => candidate.id === "test-goal-restart-room",
    );
    expect(room.working).toBe(false);
    expect(room.messages.find(
      (message: { id: string }) => message.id === "restarted-goal-card",
    )).toMatchObject({
      text: "Goal failed: OpenMausBot restarted before this goal finished.",
      goalRun: {
        status: "failed",
        detail: "OpenMausBot restarted before this goal finished.",
        turnCount: 2,
        finishedAt: expect.any(Number),
      },
    });
    expect(room.messages.find(
      (message: { id: string }) => message.id === "settled-routine-goal-card",
    )).toMatchObject({
      text: "Goal completed: The scheduled report shipped successfully.",
      goalRun: {
        status: "completed",
        detail: "The scheduled report shipped successfully.",
        turnCount: 3,
        finishedAt: 6,
      },
    });
  });

  it("attributes a paired person's message to them, and leaves the owner's own sends unstamped", async () => {
    const created = await api("POST", "/api/bots", {
      name: "Attribution",
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const person = await asPairedPerson("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1");
    expect(person.label).toBe("Safari on Mac");
    const cleanup: string[] = [bot.id];
    try {

    const theirs = await person.call("POST", `/api/bots/${bot.id}/messages`, { text: "from the paired person" });
    expect(theirs.status).toBe(202);
    expect(theirs.body.message).toMatchObject({ role: "user", sender: { name: "Safari on Mac" } });

    // A message steers into a turn its engine is running; one sent while that turn is still being set up waits for it.
    await expect.poll(() => claudePrompts().some((line) => line.includes("from the paired person")), { timeout: 10_000 }).toBe(true);
    const steered = await person.call("POST", `/api/bots/${bot.id}/messages`, { text: "and one more" });
    expect(steered.status).toBe(202);
    expect(steered.body.message).toMatchObject({ steered: true, sender: { name: "Safari on Mac" } });

    // A second bot, so this owner send cannot be folded into the turn above by a steer.
    const second = await api("POST", "/api/bots", {
      name: "Attribution owner",
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(second.status).toBe(201);
    cleanup.push(second.body.bot.id);
    const mine = await api("POST", `/api/bots/${second.body.bot.id}/messages`, { text: "from the owner" });
    expect(mine.status).toBe(202);
    expect(mine.body.message.role).toBe("user");
    expect(mine.body.message.steered).toBeUndefined();
    expect(mine.body.message.sender).toBeUndefined();

    const bots = (await api("GET", "/api/bots?messages=30")).body.bots;
    const theirMessages = bots.find((b: any) => b.id === bot.id)?.messages ?? [];
    const myMessages = bots.find((b: any) => b.id === second.body.bot.id)?.messages ?? [];
    const personKey = theirMessages.find((m: any) => m.text === "from the paired person")?.sender?.id;
    expect(personKey).toMatch(/^p_[\w-]{22}$/);
    expect(theirMessages.find((m: any) => m.text === "from the paired person")?.sender).toEqual({ name: "Safari on Mac", id: personKey });
    expect(theirMessages.find((m: any) => m.text === "and one more")?.sender).toEqual({ name: "Safari on Mac", id: personKey });
    expect(myMessages.find((m: any) => m.text === "from the owner")?.sender).toBeUndefined();
    } finally {
      // Stop the fixture turns and remove the bots and session: anything left running fails a later test.
      for (const id of cleanup) {
        await api("POST", `/api/bots/${id}/interrupt`).catch(() => undefined);
        await api("DELETE", `/api/bots/${id}`).catch(() => undefined);
      }
      await person.call("DELETE", "/api/auth/session").catch(() => undefined);
    }
  });

  it("rejects non-loopback authorities while accepting IPv4 and IPv6 loopback forms", async () => {
    expect(await statusWithHeaders({ host: "example.com" })).toBe(403);
    // The reachability probe answers strangers with the app name; node's fetch drops a custom Host header, so http.request.
    const probe = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: PORT, path: "/api/health", headers: { host: "example.com" } }, (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(probe.status).toBe(200);
    expect(probe.body).toEqual({ app: "openmausbot" });
    const brand = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: PORT, path: "/api/brand", headers: { host: "example.com" } }, (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(brand.status).toBe(200);
    expect(Reflect.get(Object(Reflect.get(Object(brand.body), "brand")), "name")).toBe("OpenMausBot");
    expect(await statusWithHeaders({ origin: "https://example.com" })).toBe(403);
    expect(await statusWithHeaders({ host: `127.0.0.2:${PORT}` })).toBe(200);
    expect(await statusWithHeaders({ host: `[::1]:${PORT}` })).toBe(200);
    expect(await statusWithHeaders({ origin: `http://[::1]:${PORT}` })).toBe(200);
  });

  it("keeps the fleet screen behind the admin entitlement on the open-source edition", async () => {
    const fleet = await api("GET", "/api/fleet");
    expect(fleet.status).toBe(403);
    expect(fleet.body.error).toContain("enterprise");
    expect((await api("POST", "/api/fleet/workspaces", { slug: "acme", admins: ["a@b.test"] })).status).toBe(403);
    expect((await api("DELETE", "/api/fleet/workspaces/acme")).status).toBe(403);
  });

  it("identifies itself on /api/health", async () => {
    const { status, body } = await api("GET", "/api/health");
    expect(status).toBe(200);
    expect(body.app).toBe("openmausbot");
    expect(typeof body.pid).toBe("number");
    expect(body.static).toBe(true);
    expect(body.eventLogDrops).toEqual({ events: expect.any(Number), bytes: expect.any(Number) });
  });

  it("keys the session cookie on the bound port", async () => {
    // The logout handler clears the session cookie by name, proving the cookie
    // is computed from the port the server actually bound rather than a stale
    // configured value. A port-fallback loop must not key cookies on a port
    // the instance never bound (cookies are not port-scoped).
    const res = await fetch(`${BASE}/api/auth/logout`, { method: "POST" });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`omb_session_${PORT}_`);
  });

  it("refuses a second live server that shares the same data directory", async () => {
    const contenderPort = await freePortBlock([0]);
    let contenderStderr = "";
    const contender = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        OMB_DATA_DIR: join(home, ".openmausbot"),
        OMB_PORT: String(contenderPort),
        OMB_STATIC_DIR: staticDir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    contender.stderr!.on("data", (chunk) => (contenderStderr += chunk));

    try {
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        // On Windows without wmic the lease reads the other server's start time through Windows PowerShell, whose first
        // start on a CI runner takes several seconds. Elsewhere the server's own start is the wait: over 5 s on a busy runner.
        const timer = setTimeout(() => reject(new Error("competing server did not exit")), process.platform === "win32" ? 30_000 : 20_000);
        timer.unref?.();
        contender.once("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      expect(result.code).not.toBe(0);
      expect(result.signal).toBeNull();
      expect(contenderStderr).toMatch(/already using this data directory.*close the other instance first/i);
      expect((await api("GET", "/api/health")).status).toBe(200);
    } finally {
      await waitForExit(contender, { signal: "SIGTERM", graceMs: 1_000 });
    }
  }, 45_000);

  it("serves packaged UI assets and preserves API 404s", async () => {
    const root = await fetch(`${BASE}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toBe("text/html");
    expect(root.headers.get("cache-control")).toBe("no-cache");
    expect(await root.text()).toContain("Packaged OpenMausBot");

    const index = await fetch(`${BASE}/index.html`);
    expect(index.headers.get("cache-control")).toBe("no-cache");
    await index.arrayBuffer();

    const manifest = await fetch(`${BASE}/manifest.webmanifest`, { headers: { host: "workspace.example.test" } });
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json");
    expect(await manifest.json()).toMatchObject({ display: "standalone" });

    const asset = await fetch(`${BASE}/assets/smoke.css`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/css");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toContain("color: white");
    // That holds only while every /assets/ file is Vite-hashed; an unhashed public/assets/ file would be pinned too.
    expect(existsSync(join(ROOT, "public", "assets"))).toBe(false);

    const spa = await fetch(`${BASE}/settings/desktop`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-type")).toBe("text/html");
    expect(spa.headers.get("cache-control")).toBe("no-cache");
    expect(await spa.text()).toContain("Packaged OpenMausBot");

    const missingChunk = await fetch(`${BASE}/assets/missing-abc123.js`);
    expect(missingChunk.status).toBe(200);
    expect(missingChunk.headers.get("content-type")).toBe("text/html");
    expect(missingChunk.headers.get("cache-control")).toBe("no-cache");
    await missingChunk.arrayBuffer();

    const unknownApi = await api("GET", "/api/not-a-real-route");
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body.error).toContain("/api/not-a-real-route");
  });

  it("lists and adds masked words on the Vault's masked routes without a value", async () => {
    const value = "mock-smoke-word-0123456789";
    const listed = await api("GET", "/api/vault/masked");
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ entries: expect.any(Array), scrubbers: expect.any(Array) });
    expect(JSON.stringify(listed.body)).not.toContain(value);

    const added = await api("POST", "/api/vault/masked/words", { value, bots: "all", label: "Mock smoke word" });
    expect(added.status).toBe(201);
    expect(JSON.stringify(added.body)).not.toContain(value);
    const after = await api("GET", "/api/vault/masked");
    expect(after.body.entries).toContainEqual(expect.objectContaining({ id: added.body.word.id, source: "custom", removable: true }));
    expect(JSON.stringify(after.body)).not.toContain(value);
    expect((await api("POST", "/api/vault/masked/words", { value, bots: "all" })).status).toBe(409);

    // This caller is a bare loopback, as a bot's shell is, so it is not at the owner's seat: the guard refuses both.
    const word = encodeURIComponent(added.body.word.id);
    const reveal = await api("POST", `/api/vault/masked/${word}/reveal`);
    expect(reveal.status).toBe(403);
    expect(JSON.stringify(reveal.body)).not.toContain(value);
    expect((await api("DELETE", `/api/vault/masked/words/${word}`)).status).toBe(403);
  });

  it("rejects malformed and oversized JSON bodies without hanging", async () => {
    const malformed = await fetch(`${BASE}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid JSON body" });

    const oversized = await fetch(`${BASE}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: { name: "x".repeat(1_000_001) } }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "body too large" });

    expect((await fetch(`${BASE}/api/health`)).status).toBe(200);
  });

  it("seeds one starter bot with its greeting", async () => {
    const { status, body } = await api("GET", "/api/bots");
    expect(status).toBe(200);
    expect(body.bots.length).toBeGreaterThanOrEqual(1);
    expect(body.bots[0].messages.length).toBeGreaterThanOrEqual(1);
  });

  it("projects privacy-safe live team-map metadata", async () => {
    const response = await api("GET", "/api/team-map");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ collaborations: expect.any(Array), queued: [], running: [] });
    for (const collaboration of response.body.collaborations) {
      expect(collaboration).toEqual({
        groupId: expect.any(String),
        botIds: [expect.any(String), expect.any(String)],
        lastAt: expect.any(Number),
      });
    }
    expect(JSON.stringify(response.body)).not.toContain("messages");
    expect(JSON.stringify(response.body)).not.toContain("prompt");
  });

  it("rejects non-object bot and channel create bodies without writing records", async () => {
    const before = await api("GET", "/api/bots?messages=0");
    for (const path of ["/api/bots", "/api/groups"]) {
      for (const body of ["null", "[]"]) {
        const response = await fetch(`${BASE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringMatching(/JSON object/) });
      }
    }
    const after = await api("GET", "/api/bots?messages=0");
    expect(after.body.bots).toHaveLength(before.body.bots.length);
    expect(after.body.groups).toHaveLength(before.body.groups.length);
  });

  it("sets and clears a room description through PATCH", async () => {
    const [first, second] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then(
      (created) => created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", { name: "Kitchen", memberIds: [first.id, second.id] })).body.group;
    try {
      const set = await api("PATCH", `/api/groups/${room.id}`, { description: "  The Family Hub Kitchen  " });
      expect(set.status).toBe(200);
      expect(set.body.group.description).toBe("The Family Hub Kitchen");

      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).description).toBe("The Family Hub Kitchen");

      const overLimit = await api("PATCH", `/api/groups/${room.id}`, { description: "x".repeat(121) });
      expect(overLimit.status).toBe(400);

      const multiline = await api("PATCH", `/api/groups/${room.id}`, { description: "first\nsecond" });
      expect(multiline.status).toBe(400);

      const cleared = await api("PATCH", `/api/groups/${room.id}`, { description: "   " });
      expect(cleared.status).toBe(200);
      // Explicit null on the wire, so a connected client's shallow merge clears its stale value.
      expect(cleared.body.group.description).toBeNull();

      const reSet = await api("PATCH", `/api/groups/${room.id}`, { description: "Back again" });
      expect(reSet.status).toBe(200);
      expect(reSet.body.group.description).toBe("Back again");

      const clearedAgain = await api("PATCH", `/api/groups/${room.id}`, { description: "" });
      expect(clearedAgain.status).toBe(200);
      expect(clearedAgain.body.group.description).toBeNull();
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [first, second]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("adds and removes room members through PATCH", async () => {
    const [first, second, third] = await Promise.all([
      api("POST", "/api/bots"),
      api("POST", "/api/bots"),
      api("POST", "/api/bots"),
    ]).then((created) => created.map((response) => response.body.bot));
    const room = (await api("POST", "/api/groups", { name: "Roster", memberIds: [first.id, second.id] })).body.group;
    try {
      const added = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [first.id, second.id, third.id] });
      expect(added.status).toBe(200);
      expect(added.body.group.memberIds).toEqual([first.id, second.id, third.id]);

      const removed = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [third.id] });
      expect(removed.status).toBe(200);
      expect(removed.body.group.memberIds).toEqual([third.id]);

      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).memberIds).toEqual([third.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [first, second, third]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("protects a team-goal lead and pauses the routine when its room is deleted", async () => {
    const [lead, other] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then(
      (created) => created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", {
      name: "Scheduled team",
      memberIds: [lead.id, other.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const created = await api("POST", "/api/routines", {
      name: "Daily room goal",
      prompt: "Prepare the daily team report",
      target: "room-goal",
      groupId: room.id,
      botId: lead.id,
      runOn: "maus",
      enabled: true,
      schedule: { type: "daily", time: "10:00", weekdays: [1, 2, 3, 4, 5] },
    });
    expect(created.status).toBe(201);
    const routineId = created.body.routine.id;
    try {
      expect((await api("PATCH", `/api/bots/${other.id}`, { chiefOfStaff: true })).status).toBe(200);
      const chiefToken = await mintTestCapability(BASE, other.id, other.threadId);
      const internalBlocked = await chiefRoomRequest(BASE, chiefToken, "manage-room", {
        roomId: room.id, action: "remove_members", memberIds: [lead.id],
      });
      expect(internalBlocked.status).toBe(409);
      expect(internalBlocked.body.error).toMatch(/pause or reassign.*team-goal routine/i);
      const blocked = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [other.id] });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/pause or reassign.*team-goal routine/i);

      expect((await api("PATCH", `/api/routines/${routineId}`, {
        botId: other.id,
      })).status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}`, { memberIds: [other.id] })).status).toBe(200);

      expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBe(200);
      const afterDelete = (await api("GET", "/api/routines")).body.routines.find(
        (routine: { id: string }) => routine.id === routineId,
      );
      expect(afterDelete).toMatchObject({ enabled: false, nextRunAt: null, groupId: room.id });
    } finally {
      await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${other.id}`).catch(() => undefined);
    }
  });

  it("refuses to empty a room's roster", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Never empty", memberIds: [bot.id] })).body.group;
    try {
      for (const memberIds of [[], ["no-such-bot"]]) {
        const attempted = await api("PATCH", `/api/groups/${room.id}`, { memberIds });
        expect(attempted.status).toBe(400);
        expect(attempted.body.error).toMatch(/at least one bot|unknown room member/i);
      }
      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).memberIds).toEqual([bot.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses a room whose every member is archived", async () => {
    const [archived, active] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then(
      (created) => created.map((response) => response.body.bot),
    );
    await api("PATCH", `/api/bots/${archived.id}`, { hidden: true });
    try {
      const refused = await api("POST", "/api/groups", { name: "All archived", memberIds: [archived.id] });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/at least one active bot/i);

      const created = await api("POST", "/api/groups", {
        name: "Mixed roster",
        memberIds: [archived.id, active.id],
      });
      expect(created.status).toBe(201);
      await api("DELETE", `/api/groups/${created.body.group.id}`);
    } finally {
      for (const bot of [archived, active]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("deduplicates repeated room members while preserving their first-seen order", async () => {
    const [first, second] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then(
      (created) => created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", { name: "Unique roster", memberIds: [first.id] })).body.group;
    try {
      const patched = await api("PATCH", `/api/groups/${room.id}`, {
        memberIds: [second.id, first.id, second.id, first.id],
      });
      expect(patched.status).toBe(200);
      expect(patched.body.group.memberIds).toEqual([second.id, first.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [first, second]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps direct-message channels a fixed pair at the API boundary", async () => {
    const attempted = await api("PATCH", "/api/groups/test-dm", { memberIds: ["test-bot-a"] });
    expect(attempted.status).toBe(400);
    expect(attempted.body.error).toMatch(/direct-message.*members/i);
    const state = await api("GET", "/api/bots");
    const dm = state.body.groups.find((group: { id: string }) => group.id === "test-dm");
    expect(dm.memberIds).toEqual(["test-bot-a", "test-bot-b"]);
  });

  it("hands the lead to a remaining member when the lead leaves the room", async () => {
    const [lead, other] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then((created) =>
      created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", { name: "Handover", memberIds: [lead.id, other.id] })).body.group;
    try {
      expect(room.defaultResponder).toEqual({ kind: "member", botId: lead.id });
      const patched = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [other.id] });
      expect(patched.status).toBe(200);
      expect(patched.body.group.defaultResponder).toEqual({ kind: "member", botId: other.id });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [lead, other]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("makes a room ready to chat at once, named after its bots, and still takes an older client's setup", async () => {
    const bot = (await api("GET", "/api/bots")).body.bots[0];
    const created = await api("POST", "/api/groups", { memberIds: [bot.id] });
    expect(created.status).toBe(201);
    const group = created.body.group;
    try {
      expect(group).toMatchObject({ name: bot.name, bulletin: "", defaultResponder: { kind: "member", botId: bot.id }, setupSkippedAt: null, messages: [] });
      expect(group.setupCompletedAt).toEqual(expect.any(Number));
      const again = await api("POST", "/api/groups", { memberIds: [bot.id] });
      expect(again.body.group.name).toBe(`${bot.name} 2`);
      await api("DELETE", `/api/groups/${again.body.group.id}`);

      const older = await api("PATCH", `/api/groups/${group.id}/setup`, {
        action: "complete",
        cwd: null,
        bulletin: "shared brief",
        defaultResponder: { kind: "member", botId: bot.id },
      });
      expect(older.status).toBe(200);
      expect(older.body.group).toMatchObject({ bulletin: "shared brief", setupCompletedAt: group.setupCompletedAt });

      expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "first words" })).status).toBe(202);
    } finally {
      await api("POST", `/api/groups/${group.id}/interrupt`, {});
      await api("DELETE", `/api/groups/${group.id}`);
    }
  });

  it("creates an MCP-ready channel in one request without exposing partial setup", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const created = await api("POST", "/api/groups", {
      name: "Atomic setup",
      memberIds: [bot.id],
      section: "Work",
      setup: {
        bulletin: "Keep updates concise.",
        defaultResponder: { kind: "mentions" },
      },
    });
    expect(created.status).toBe(201);
    const group = created.body.group;
    try {
      expect(group).toMatchObject({
        name: "Atomic setup",
        memberIds: [bot.id],
        section: "Work",
        bulletin: "Keep updates concise.",
        defaultResponder: { kind: "mentions" },
        setupSkippedAt: null,
      });
      expect(group.setupCompletedAt).toEqual(expect.any(Number));
      expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "A quiet update" })).status).toBe(202);
    } finally {
      await api("POST", `/api/groups/${group.id}/interrupt`, {});
      await api("DELETE", `/api/groups/${group.id}`);
    }
  });

  it("returns the canonical stored user message for direct and channel sends", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    let room: any;
    try {
      const direct = await api("POST", `/api/bots/${bot.id}/messages`, { text: "canonical direct" });
      expect(direct.status).toBe(202);
      expect(direct.body).toMatchObject({
        ok: true,
        threadId: bot.threadId,
        message: {
          id: expect.any(String),
          at: expect.any(Number),
          role: "user",
          kind: "text",
          text: "canonical direct",
        },
      });
      const afterDirect = (await api("GET", "/api/bots?messages=20")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(direct.body.message).not.toHaveProperty("requestPending");
      expect(afterDirect.messages.find((message: { id: string }) => message.id === direct.body.message.id))
        .toEqual({ ...direct.body.message, requestPending: true });

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      room = (await api("POST", "/api/groups", {
        name: "Canonical response room",
        memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
      })).body.group;
      const channel = await api("POST", `/api/groups/${room.id}/messages`, { text: "canonical channel" });
      expect(channel.status).toBe(202);
      expect(channel.body).toMatchObject({
        ok: true,
        threadId: room.threadId,
        message: {
          id: expect.any(String),
          at: expect.any(Number),
          role: "user",
          kind: "text",
          text: "canonical channel",
        },
      });
      const afterChannel = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(afterChannel.messages.find((message: { id: string }) => message.id === channel.body.message.id))
        .toEqual(channel.body.message);
    } finally {
      if (room) await api("DELETE", `/api/groups/${room.id}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("deduplicates direct send retries by sendId, including after the accepted task becomes inactive", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const originalThreadId = bot.threadId;
    const sendId = "direct_retry_1234567890";
    const request = { text: "retry this direct message once", threadId: originalThreadId, sendId };
    try {
      const first = await api("POST", `/api/bots/${bot.id}/messages`, request);
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({
        ok: true,
        threadId: originalThreadId,
        message: { role: "user", kind: "text", text: request.text, sendId },
      });

      const duplicate = await api("POST", `/api/bots/${bot.id}/messages`, request);
      expect(duplicate.status).toBe(202);
      expect(first.body.message).not.toHaveProperty("requestPending");
      const pendingReceipt = { ...first.body, message: { ...first.body.message, requestPending: true } };
      expect(duplicate.body).toEqual(pendingReceipt);

      const conflict = await api("POST", `/api/bots/${bot.id}/messages`, {
        ...request,
        text: "a different message cannot reuse that identity",
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toMatch(/sendId already belongs/i);

      const invalid = await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "invalid identity must not land",
        threadId: originalThreadId,
        sendId: "short",
      });
      expect(invalid.status).toBe(400);

      const accepted = (await api("GET", "/api/bots?messages=50")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(accepted.messages.filter((message: { role: string; sendId?: string }) =>
        message.role === "user" && message.sendId === sendId
      )).toHaveLength(1);
      expect(accepted.messages.some((message: { text?: string }) => message.text === "invalid identity must not land"))
        .toBe(false);

      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: originalThreadId });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }, { timeout: 5_000 }).toBe(false);

      const nextTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Now active" });
      expect(nextTask.status).toBe(201);
      expect(nextTask.body.task.threadId).not.toBe(originalThreadId);

      const inactiveRetry = await api("POST", `/api/bots/${bot.id}/messages`, request);
      expect(inactiveRetry.status).toBe(202);
      expect(inactiveRetry.body).toEqual({
        ...pendingReceipt, message: { ...pendingReceipt.message, requestCancelled: true },
      });
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(current.threadId).toBe(nextTask.body.task.threadId);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("replaces a first-message snippet title after the bot replies, using both excerpts", async () => {
    writeFileSync(oneShotTextFile, "Fix login timeout\n");
    rmSync(oneShotTextDump, { force: true });
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    try {
      const sent = await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "every login hangs after the session expires",
      });
      expect(sent.status).toBe(202);
      await releaseTurn(bot.id);
      await expect.poll(() => storedTitle(bot.id, sent.body.threadId), { timeout: 5_000 }).toBe("Fix login timeout");
      const state = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
      expect(state.tasks.find((task: { threadId: string }) => task.threadId === sent.body.threadId).title).toBe("Main");
      const { prompt } = JSON.parse(readFileSync(oneShotTextDump, "utf8"));
      expect(prompt).toContain("every login hangs after the session expires");
      expect(prompt).toContain("Bot: released");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
      rmSync(oneShotTextFile, { force: true });
    }
  });

  it("validates and saves the title model without losing the follow-up setting", async () => {
    try {
      expect((await api("PATCH", "/api/config", { threadTitles: { model: { instanceId: "missing", model: "missing" } } })).status).toBe(400);
      const model = { instanceId: "claude", model: "claude-sonnet-5" };
      expect((await api("PATCH", "/api/config", { threadTitles: { model } })).status).toBe(200);
      const configured = await api("PATCH", "/api/config", { threadTitles: { followUp: true } });
      expect(configured.status).toBe(200);
      expect(configured.body.threadTitles).toMatchObject({ model, followUp: true });
      expect((await api("GET", "/api/config")).body.threadTitles).toMatchObject({ model, followUp: true });
      expect((await api("PATCH", "/api/config", { threadTitles: { model: null } })).body.threadTitles).toMatchObject({ model: null, followUp: true });
    } finally {
      await api("PATCH", "/api/config", { threadTitles: { model: null, followUp: false } });
    }
  });
});
