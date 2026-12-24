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