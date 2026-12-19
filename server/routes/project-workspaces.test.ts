import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { ProjectWorkspaceService } from "../project-workspaces.ts";
import { createProjectWorkspaceRoutes } from "./project-workspaces.ts";

const session = {
  id: "session-1", email: "person@example.com", authMethod: "entra-oidc",
  issuer: "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0",
  tenantId: "11111111-1111-4111-8111-111111111111", objectId: "22222222-2222-4222-8222-222222222222",
  entraGroups: ["33333333-3333-4333-8333-333333333333"],
} as SessionRecord;
const auth: RequestAuth = { kind: "session", session, via: "cookie", scopes: ["client"] };

async function call(body: unknown, credential?: string) {
  const create = vi.fn(async () => ({ status: 201, computer: { spec: {} } }));
  const route = createProjectWorkspaceRoutes({ service: { create } as unknown as ProjectWorkspaceService });
  let status = 0;
  let response: unknown;
  await route({
    req: { headers: { "content-type": "application/json", ...(credential === undefined ? {} : { "x-omb-forgejo-credential": credential }) } } as IncomingMessage,
    res: { setHeader: vi.fn() } as unknown as ServerResponse,
    url: new URL("https://example.com/api/projects/alpha/computers"), path: "/api/projects/alpha/computers", method: "POST", auth,
    json: (_res, code, value) => { status = code; response = value; },
    readBody: async () => body,
  });
  return { create, status, response };
}

describe("Project workspace HTTP input", () => {
  it.each(["image", "class", "classRef", "path", "worktree", "subPath", "projectRef", "user"])("rejects caller-supplied %s", async field => {
    const result = await call({ task: "one", [field]: "attacker-controlled" });
    expect(result.status).toBe(400);
    expect(result.create).not.toHaveBeenCalled();
  });

  it("derives the caller from the stable Entra person key and session groups", async () => {
    const result = await call({ task: "one" });
    expect(result.status).toBe(201);
    expect(result.create).toHaveBeenCalledWith({
      person: personKey(session), authMethod: "entra-oidc", entraGroups: session.entraGroups,
    }, "alpha", { task: "one" });
  });

  it("passes an operation credential only to the lifecycle and never returns it", async () => {
    const result = await call({ task: "one" }, "synthetic-operation-pat");
    expect(result.status).toBe(201);
    expect(result.create).toHaveBeenCalledWith(expect.anything(), "alpha", { task: "one" }, "synthetic-operation-pat");
    expect(JSON.stringify(result.response)).not.toContain("synthetic-operation-pat");
  });

  it("wires commit/non-force-push and cleanup through the Project service", async () => {
    const commitAndPush = vi.fn(async () => ({ sha: "a".repeat(40) }));
    const cleanup = vi.fn(async () => ({ cleanup: { state: "deleted-disposable" }, deletedComputers: 1 }));
    const route = createProjectWorkspaceRoutes({ service: { commitAndPush, cleanup } as unknown as ProjectWorkspaceService });
    const invoke = async (path: string, body: unknown) => {
      let status = 0;
      let response: unknown;
      await route({
        req: { headers: { "content-type": "application/json", "x-omb-forgejo-credential": "rotated-pat" } } as unknown as IncomingMessage,
        res: { setHeader: vi.fn() } as unknown as ServerResponse,
        url: new URL(`https://example.com${path}`), path, method: "POST", auth,
        json: (_res, code, value) => { status = code; response = value; },
        readBody: async () => body,
      });
      return { status, response };
    };
    await expect(invoke("/api/projects/alpha/computers/one/git", { message: "Complete" })).resolves.toMatchObject({ status: 200 });
    expect(commitAndPush).toHaveBeenCalledWith(expect.anything(), "alpha", "one", { message: "Complete" }, "rotated-pat");
    await expect(invoke("/api/projects/alpha/computers/cleanup", {})).resolves.toMatchObject({ status: 200, response: { deletedComputers: 1 } });
    expect(cleanup).toHaveBeenCalledWith(expect.anything(), "alpha");
  });
});
