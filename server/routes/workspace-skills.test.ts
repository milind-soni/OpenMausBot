import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createWorkspaceSkillsRoutes } from "./workspace-skills.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function routes() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-workspace-skills-route-"));
  dirs.push(dataDir);
  return createWorkspaceSkillsRoutes({ store: { bots: () => [], bot: () => undefined } as never, team: false, localAvailable: true, dataDir });
}

// url.pathname keeps the escapes, so a segment that is not valid percent-encoding reaches the handler as typed.
const BAD = "%E0%A4%A";

describe("a workspace skill route and a path segment that is not valid percent-encoding", () => {
  it.each([
    ["PATCH", `/api/workspace-skills/item/${BAD}`],
    ["DELETE", `/api/workspace-skills/item/${BAD}`],
    ["GET", `/api/workspace-skills/item/${BAD}/file`],
    ["POST", `/api/workspace-skills/item/${BAD}/duplicate`],
    ["DELETE", `/api/workspace-skills/linked-folders/${BAD}`],
    ["PATCH", `/api/workspace-skills/plugins/${BAD}`],
    ["DELETE", `/api/workspace-skills/plugins/${BAD}`],
  ])("answers %s %s with 400 instead of throwing", async (method, path) => {
    const reply = await callRoute(routes(), { method, path, auth: owner });
    expect(reply.status).toBe(400);
    expect(String(reply.body.error)).toMatch(/percent-encoding/);
  });

  it("still answers a well-formed id that names no skill", async () => {
    const reply = await callRoute(routes(), { method: "GET", path: "/api/workspace-skills/item/ws%3Amissing/file", auth: owner });
    expect(reply.status).toBe(404);
  });

  it("still answers a well-formed plugin name that names no plugin", async () => {
    const reply = await callRoute(routes(), { method: "DELETE", path: "/api/workspace-skills/plugins/missing-plugin", auth: owner });
    expect(reply.status).toBe(404);
  });
});

describe("POST /api/workspace-skills/import collision handling", () => {
  const skillText = (version: string, body = "Do work.") =>
    `---\nname: check-lists\ndescription: Checklist helper\nmetadata:\n  version: "${version}"\n---\n\n${body}\n`;

  const upload = (version: string, body?: string) => ([{
    path: "check-lists/SKILL.md",
    base64: Buffer.from(skillText(version, body), "utf8").toString("base64"),
  }]);

  it("returns 409 conflicts on ask, then resolves via merge-scope, update, or explicit rename", async () => {
    const handler = routes();
    const first = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-a"] }, onCollision: "ask" },
    });
    expect(first.status).toBe(201);

    const askIdentical = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "ask" },
    });
    expect(askIdentical.status).toBe(409);
    expect(askIdentical.body.conflicts).toMatchObject([
      { name: "check-lists", identical: true, existingVersion: "1.0.0", incomingVersion: "1.0.0" },
    ]);

    // Pasted text imports also respect onCollision: "ask".
    const askText = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { text: skillText("2.0.0", "Updated text."), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "ask" },
    });
    expect(askText.status).toBe(409);
    expect(askText.body.conflicts).toMatchObject([
      { name: "check-lists", identical: false, existingVersion: "1.0.0", incomingVersion: "2.0.0" },
    ]);

    const merged = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { files: upload("1.0.0"), scope: { allBots: false, departments: [], bots: ["bot-b"] }, onCollision: "merge-scope" },
    });
    expect(merged.status).toBe(201);
    expect((merged.body.skills as Array<{ name: string; scope: { bots: string[] } }>)[0]).toMatchObject({
      name: "check-lists",
      scope: { bots: ["bot-a", "bot-b"] },
    });

    const updated = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { files: upload("2.0.0", "New body."), scope: { allBots: false, departments: ["Ops"], bots: [] }, onCollision: "update" },
    });
    expect(updated.status).toBe(201);
    expect((updated.body.skills as Array<{ name: string; scope: { departments: string[]; bots: string[] } }>)[0]).toMatchObject({
      name: "check-lists",
      scope: { departments: ["Ops"], bots: ["bot-a", "bot-b"] },
    });

    // Omitting onCollision keeps legacy rename behavior for older callers.
    const legacy = await callRoute(handler, {
      method: "POST",
      path: "/api/workspace-skills/import",
      auth: owner,
      body: { files: upload("2.0.0", "Legacy copy.") },
    });
    expect(legacy.status).toBe(201);
    expect((legacy.body.skills as Array<{ name: string }>)[0]!.name).toBe("check-lists-2");
  });
});
