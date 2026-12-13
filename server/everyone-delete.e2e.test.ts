// Deleting the team's "Everyone" room sticks: the server remembers it until someone opens Everyone again on purpose.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PORT = workerPort(28800, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

describe("deleting Everyone e2e", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const meta = async () => (await api("GET", "/api/sidebar-sections/meta")).body;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-everyone-delete-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(PORT) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("remembers a deleted Everyone and forgets that once it is opened again", async () => {
    const botIds: string[] = [];
    for (const name of ["Atlas", "Echo"]) {
      const bot = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${bot.id}`, { name });
      botIds.push(bot.id);
    }
    const opened = await api("POST", "/api/groups/default", { kind: "team" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect((await meta()).everyoneRemoved).toBeUndefined();

    const deleted = await api("DELETE", `/api/groups/${opened.body.group.id}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect((await api("GET", `/api/groups/${opened.body.group.id}`)).status).toBe(404);
    expect((await meta()).everyoneRemoved).toBe(true);

    // Another room going is not Everyone going.
    const other = await api("POST", "/api/groups", { name: "Side room", memberIds: botIds });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    await api("DELETE", `/api/groups/${other.body.group.id}`);
    expect((await meta()).everyoneRemoved).toBe(true);

    const reopened = await api("POST", "/api/groups/default", { kind: "team" });
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(201);
    expect(reopened.body.group.id).not.toBe(opened.body.group.id);
    expect((await api("POST", "/api/groups/default", { kind: "team" })).status).toBe(200);
    expect((await meta()).everyoneRemoved).toBeUndefined();
  });
});
