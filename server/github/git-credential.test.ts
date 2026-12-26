import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { GIT_CREDENTIAL_TTL_MS, createGitCredentialRoutes, resetGitCredentials, unboxedGitCredential } from "./git-credential.ts";
import { GIT_CREDENTIAL_HEADER, GIT_CREDENTIAL_PATH, unboxedGitEnv } from "./git-env.ts";
import { provideGithubSignIn } from "./token.ts";

const TOKEN = "ghp_helperFakeToken0123456789abcdefABCD";
const loopback = { kind: "loopback", scopes: [] } as unknown as RequestAuth;

/** The route behind a plain server, with `auth` standing in for the auth gate's verdict. */
async function serve(route: ReturnType<typeof createGitCredentialRoutes>, auth: RequestAuth = loopback): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }).then((out) => { if (!res.headersSent) res.writeHead(404).end(); return out; });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { server, port: (server.address() as AddressInfo).port };
}

describe("the unboxed credential helper", () => {
  let server: Server | null = null, dir: string | null = null, credentials: string | null = null, clock = 1_800_000_000_000;
  const credentialDir = () => (credentials ??= mkdtempSync(join(tmpdir(), "omb-git-credentials-")));
  const helperInfo = () => {
    const root = credentialDir();
    const spawns = readdirSync(root).filter((name) => name.startsWith("spawn-"));
    expect(spawns).toHaveLength(1);
    const helperDir = join(root, spawns[0]!);
    const script = join(helperDir, "helper.sh");
    const secret = /x-omb-git-credential: ([A-Za-z0-9_-]+)/.exec(readFileSync(script, "utf8"))![1]!;
    return { dir: helperDir, script, secret };
  };
  afterEach(async () => {
    resetGitCredentials();
    provideGithubSignIn(null);
    await new Promise<void>((done) => server ? server.close(() => done()) : done());
    server = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
    if (credentials) rmSync(credentials, { recursive: true, force: true });
    credentials = null;
  });

  it("is added only where the route is served, enabled and signed in, after the person's own git settings", () => {
    const env = { PATH: "/usr/bin", GIT_CONFIG_PARAMETERS: "'user.name=Me'" };
    expect(unboxedGitCredential(env)).toBeNull();
    let enabled = false;
    createGitCredentialRoutes({ port: 8799, enabled: () => enabled, dir: credentialDir() });
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: (who) => who === "owner" });
    expect(unboxedGitCredential(env)).toBeNull();
    enabled = true;
    const added = unboxedGitCredential(env)!;
    const helper = helperInfo();
    expect(added.env.GIT_CONFIG_PARAMETERS!.startsWith("'user.name=Me' 'credential.https://github.com.helper=!f() { . ")).toBe(true);
    expect(added.env.PATH).toBe("/usr/bin");
    expect(JSON.stringify(added.env)).not.toContain(TOKEN);
    expect(JSON.stringify(added.env)).not.toContain(helper.secret);
    expect(JSON.stringify(added.env)).not.toContain(GIT_CREDENTIAL_PATH);
    expect(JSON.stringify(added.env)).not.toContain("x-omb-git-credential");
    expect(readFileSync(helper.script, "utf8")).toContain(`x-omb-git-credential: ${helper.secret}`);
    if (process.platform !== "win32") {
      expect(statSync(helper.script).mode & 0o777).toBe(0o600);
      expect(statSync(helper.dir).mode & 0o777).toBe(0o700);
    }
    added.release();
    expect(existsSync(helper.dir)).toBe(false);
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => false });
    expect(unboxedGitCredential(env)).toBeNull();
  });

  it("registers the route even when the helper folder cannot be made, and then adds no helper", () => {
    dir = mkdtempSync(join(tmpdir(), "omb-git-helper-"));
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "occupied");
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    let route: ReturnType<typeof createGitCredentialRoutes> | null = null;
    expect(() => { route = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: join(blocker, "git-credential") }); }).not.toThrow();
    expect(route).not.toBeNull();
    expect(unboxedGitCredential({})).toBeNull();
  });

  it("clears stale helper folders when the route starts, creates none for a missing folder, and keeps live ones", () => {
    const root = credentialDir();
    mkdirSync(join(root, "spawn-stale"), { recursive: true });
    writeFileSync(join(root, "spawn-stale", "helper.sh"), "stale");
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    createGitCredentialRoutes({ port: 1, enabled: () => true, dir: root });
    expect(existsSync(join(root, "spawn-stale"))).toBe(false);
    const missing = join(root, "missing-parent", "helpers");
    expect(() => createGitCredentialRoutes({ port: 1, enabled: () => true, dir: missing })).not.toThrow();
    expect(existsSync(missing)).toBe(false);
    createGitCredentialRoutes({ port: 1, enabled: () => true, dir: root });
    const added = unboxedGitCredential({})!;
    const { dir: liveDir } = helperInfo();
    createGitCredentialRoutes({ port: 1, enabled: () => true, dir: root });
    expect(existsSync(liveDir)).toBe(true);
    added.release();
  });

  it("answers git's credential lines to the loopback with a live secret only, and nothing once the process exited", async () => {
    createGitCredentialRoutes({ port: 1, enabled: () => true, now: () => clock, dir: credentialDir() });
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    const route = createGitCredentialRoutes({ port: 1, enabled: () => true, now: () => clock, dir: credentialDir() });
    ({ server } = await serve(route));
    const port = (server.address() as AddressInfo).port;
    const added = unboxedGitCredential({})!;
    const { secret } = helperInfo();
    const ask = (headers: Record<string, string>, method = "GET") => fetch(`http://127.0.0.1:${port}${GIT_CREDENTIAL_PATH}`, { method, headers });
    const good = await ask({ [GIT_CREDENTIAL_HEADER]: secret });
    expect(good.status).toBe(200);
    expect(good.headers.get("cache-control")).toBe("no-store");
    expect(await good.text()).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    expect((await ask({})).status).toBe(403);
    // One character off. The secret is random base64url, so a fixed replacement character would be the secret itself
    // one time in 64 (this test failed that way once): pick one that differs from the last.
    const wrong = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
    expect(wrong).not.toBe(secret);
    expect((await ask({ [GIT_CREDENTIAL_HEADER]: wrong })).status).toBe(403);
    expect((await ask({ [GIT_CREDENTIAL_HEADER]: secret }, "POST")).status).toBe(403);
    clock += GIT_CREDENTIAL_TTL_MS;
    expect((await ask({ [GIT_CREDENTIAL_HEADER]: secret })).status).toBe(403);
    clock -= GIT_CREDENTIAL_TTL_MS;
    added.release();
    expect((await ask({ [GIT_CREDENTIAL_HEADER]: secret })).status).toBe(403);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("revokes the secret and does not throw when the helper folder cannot be removed", async () => {
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    const route = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: credentialDir() });
    ({ server } = await serve(route));
    const added = unboxedGitCredential({})!;
    const { dir: helperDir, secret } = helperInfo();
    chmodSync(helperDir, 0o500);
    try {
      expect(() => added.release()).not.toThrow();
      expect(() => added.release()).not.toThrow();
    } finally {
      if (existsSync(helperDir)) chmodSync(helperDir, 0o700);
    }
    const port = (server.address() as AddressInfo).port;
    expect((await fetch(`http://127.0.0.1:${port}${GIT_CREDENTIAL_PATH}`, { headers: { [GIT_CREDENTIAL_HEADER]: secret } })).status).toBe(403);
  });

  it("never answers a session or a shared server's bot shells, and nothing for a signed-out server", async () => {
    provideGithubSignIn({ token: async () => null, reportAuthFailure: () => {}, signedIn: () => true });
    const route = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: credentialDir() });
    expect(unboxedGitCredential({})).not.toBeNull();
    const { secret } = helperInfo();
    for (const auth of [{ kind: "session", scopes: ["admin"] }, { kind: "loopback", scopes: [], trust: "service" }]) {
      ({ server } = await serve(route, auth as unknown as RequestAuth));
      expect((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${GIT_CREDENTIAL_PATH}`, { headers: { [GIT_CREDENTIAL_HEADER]: secret } })).status).toBe(403);
      await new Promise<void>((done) => server!.close(() => done()));
    }
    ({ server } = await serve(route));
    expect((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${GIT_CREDENTIAL_PATH}`, { headers: { [GIT_CREDENTIAL_HEADER]: secret } })).status).toBe(204);
  });

  it("refuses a secret or port that is not one", () => {
    expect(() => unboxedGitEnv({ port: 8799, secret: "a b", script: "/tmp/helper.sh" })).toThrow();
    expect(() => unboxedGitEnv({ port: 0, secret: "a".repeat(24), script: "/tmp/helper.sh" })).toThrow();
    expect(() => unboxedGitEnv({ port: 8799, secret: "a".repeat(24), script: "" })).toThrow();
    expect(() => unboxedGitEnv({ port: 8799, secret: "a".repeat(24), script: "/tmp/a\nb" })).toThrow();
  });

  // The helper as git runs it: `git credential fill` with the spawn's environment, through git's shell and curl.
  const haveTools = spawnSync("git", ["--version"]).status === 0 && spawnSync("curl", ["--version"]).status === 0;
  it.skipIf(!haveTools)("keeps the secret out of the spawn environment and git's config listing", async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-git-helper-"));
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    createGitCredentialRoutes({ port: 1, enabled: () => true, dir: credentialDir() });
    const added = unboxedGitCredential({ PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "nothing"), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) })!;
    const { secret } = helperInfo();
    expect(JSON.stringify(added.env)).not.toContain(secret);
    const listed = await new Promise<string>((resolve) => {
      const child = spawn("git", ["config", "--list"], { env: added.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("close", () => resolve(out));
    });
    expect(listed).toContain("credential.https://github.com.helper");
    expect(listed).not.toContain(secret);
    added.release();
  });

  it.skipIf(!haveTools)("uses an absolute helper path when the data folder is given relative, from any working directory", async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-git-helper-"));
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    const relativeDir = () => relative(process.cwd(), credentialDir());
    const route = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: relativeDir() });
    ({ server } = await serve(route));
    createGitCredentialRoutes({ port: (server.address() as AddressInfo).port, enabled: () => true, dir: relativeDir() });
    const added = unboxedGitCredential({ PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "nothing"), GIT_TERMINAL_PROMPT: "0", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) })!;
    const elsewhere = join(dir, "nested", "work");
    mkdirSync(elsewhere, { recursive: true });
    const result = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const child = spawn("git", ["credential", "fill"], { cwd: elsewhere, env: added.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("close", (status) => resolve({ status, out }));
      child.stdin.end("protocol=https\nhost=github.com\n\n");
    });
    expect(result.status).toBe(0);
    expect(result.out).toContain(`password=${TOKEN}\n`);
    added.release();
  });

  it.skipIf(!haveTools)("gives git the token for github.com, after a helper of the person's own that has nothing, and nothing for another host", async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-git-helper-"));
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    const route = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: credentialDir() });
    ({ server } = await serve(route));
    createGitCredentialRoutes({ port: (server.address() as AddressInfo).port, enabled: () => true, dir: credentialDir() });
    const base = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "nothing"), GIT_TERMINAL_PROMPT: "0", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    const added = unboxedGitCredential({ ...base, GIT_CONFIG_PARAMETERS: "'credential.helper=!true'" })!;
    const fill = (host: string, env: Record<string, string | undefined>) => new Promise<{ status: number | null; out: string }>((resolve) => {
      const child = spawn("git", ["credential", "fill"], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("close", (status) => resolve({ status, out }));
      child.stdin.end(`protocol=https\nhost=${host}\n\n`);
    });
    const github = await fill("github.com", added.env);
    expect(github.status).toBe(0);
    expect(github.out).toContain("username=x-access-token\n");
    expect(github.out).toContain(`password=${TOKEN}\n`);
    expect((await fill("gitlab.example", added.env)).status).not.toBe(0);
    added.release();
  });

  it.skipIf(!haveTools)("leaves the person's own working credentials in charge: their helper answers and ours is never asked", async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-git-helper-"));
    provideGithubSignIn({ token: async () => TOKEN, reportAuthFailure: () => {}, signedIn: () => true });
    let asked = 0;
    const counted = createGitCredentialRoutes({ port: 1, enabled: () => true, dir: credentialDir() });
    ({ server } = await serve(async (ctx) => { asked += 1; return counted(ctx); }));
    createGitCredentialRoutes({ port: (server.address() as AddressInfo).port, enabled: () => true, dir: credentialDir() });
    const own = "'credential.helper=!f() { echo username=me; echo password=mine; }; f'";
    const added = unboxedGitCredential({ PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "nothing"), GIT_CONFIG_PARAMETERS: own, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) })!;
    const out = await new Promise<string>((resolve) => {
      const child = spawn("git", ["credential", "fill"], { env: added.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"] });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.on("close", () => resolve(text));
      child.stdin.end("protocol=https\nhost=github.com\n\n");
    });
    expect(out).toContain("password=mine");
    expect(asked).toBe(0);
    added.release();
  });
});
