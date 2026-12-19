import { describe, expect, it, vi } from "vitest";
import { createForgejoClient, ForgejoError, forgejoOrigin } from "./client.ts";

const origin = "http://127.0.0.1:32123";
const repository = {
  name: "project-workspace",
  default_branch: "main",
  clone_url: `${origin}/alice/project-workspace.git`,
  owner: { login: "alice" },
};

function client(response: () => Response | Promise<Response>) {
  return createForgejoClient({ origin, serviceToken: "service-test-token", fetch: vi.fn(async () => response()) });
}

async function failure(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ name: "ForgejoError", code });
}

describe("Forgejo REST contracts", () => {
  it("checks the supported API and reads an allowlisted repository", async () => {
    const api = client(() => Response.json({ version: "1.22.0+gitea-1.22" }));
    await expect(api.checkVersion()).resolves.toBe("1.22.0+gitea-1.22");
    const repositories = client(() => Response.json(repository));
    await expect(repositories.ensureRepository("alice", "project-workspace")).resolves.toEqual({
      owner: "alice", name: "project-workspace", defaultBranch: "main", cloneUrl: repository.clone_url,
    });
  });

  it("creates a missing private common repository for the selected user", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/repos/alice/project-workspace")) return new Response("missing", { status: 404 });
      expect(url).toBe(`${origin}/api/v1/admin/users/alice/repos`);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "project-workspace", private: true, auto_init: true, default_branch: "main" });
      return Response.json(repository);
    });
    const api = createForgejoClient({ origin, serviceToken: "service-test-token", fetch: fetchMock });
    await expect(api.ensureRepository("alice", "project-workspace")).resolves.toMatchObject({ owner: "alice", name: "project-workspace" });
  });

  it("distinguishes missing, revoked, wrong-user, and unauthorized-client credentials", async () => {
    const api = client(() => Response.json({ login: "alice" }));
    await failure(api.verifyUser("alice", ""), "missing-credentials");
    await failure(client(() => new Response("no", { status: 401 })).verifyUser("alice", "revoked-test-token"), "credentials-revoked");
    await failure(client(() => Response.json({ login: "bob" })).verifyUser("alice", "alice-test-token"), "unauthorized-user");
    await failure(client(() => new Response("no", { status: 403 })).verifyUser("alice", "alice-test-token"), "unauthorized-client");
  });

  it("distinguishes invalid service authentication and permission failures", async () => {
    await failure(client(() => new Response("no", { status: 401 })).ensureRepository("alice", "project-workspace"), "invalid-service-auth");
    await failure(client(() => new Response("no", { status: 403 })).ensureRepository("alice", "project-workspace"), "permission-denied");
  });

  it("rejects malformed responses and unsupported versions", async () => {
    await failure(client(() => new Response("not-json")).checkVersion(), "malformed-response");
    await failure(client(() => Response.json({ version: "0.9.0" })).checkVersion(), "unsupported-version");
    await failure(client(() => Response.json({ ...repository, clone_url: "https://evil.invalid/alice/project-workspace.git" })).ensureRepository("alice", "project-workspace"), "malformed-response");
  });

  it("maps timeout and service-unavailable failures without exposing credentials", async () => {
    const secret = "service-test-token";
    const timeout = client(() => Promise.reject(new DOMException("slow", "TimeoutError")));
    const unavailable = client(() => new Response("down", { status: 503 }));
    for (const [promise, code] of [[timeout.checkVersion(), "timeout"], [unavailable.checkVersion(), "service-unavailable"]] as const) {
      const error = await promise.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ForgejoError);
      expect(error).toMatchObject({ code });
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
    }
  });

  it("accepts only exact origins without userinfo or paths", () => {
    expect(forgejoOrigin("https://forgejo.example")).toBe("https://forgejo.example");
    for (const value of ["https://user:secret@forgejo.example", "https://forgejo.example/subpath", "http://forgejo.example"]) {
      expect(() => forgejoOrigin(value)).toThrow(ForgejoError);
    }
  });
});
