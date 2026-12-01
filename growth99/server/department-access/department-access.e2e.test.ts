// A real server, an admin and two members: DevOps and Infra see only their own department's bots.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SessionRegistry } from "../../../server/sessions.ts";
import { removeTempDir, waitForExit } from "../../../server/testing/cleanup.ts";
import { freePortBlock } from "../../../server/testing/ports.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BOSS = "boss@example.test";
const ANA = "ana@example.test";
const RAJ = "raj@example.test";
const BASE_PATH = "/api/growth99/department-access";

let child: ChildProcess;
let home: string;
let base = "";
let log = "";
const tokens: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, as = BOSS): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[as]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const botNames = async (as: string): Promise<string[]> => (await api("GET", "/api/bots", undefined, as)).body.bots.map((bot: { name: string }) => bot.name).sort();

async function start(): Promise<void> {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(ROOT, "server", "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (c) => (log += c));
  child.stderr!.on("data", (c) => (log += c));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("Growth99 department access, end to end", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "g99-department-access-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ signIn: { admins: [BOSS], members: [ANA, RAJ] } }));
    const role = (email: string) => (email === BOSS ? ["admin", "client"] as const : ["client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, ANA, RAJ]) tokens[email] = registry.issue({ label: email, email, scopes: [...role(email)] }).token;
    registry.close();
    await start();
    for (const [name, section] of [["Deployer", "DevOps"], ["Netbot", "Infra"], ["Helper", ""]] as const) {
      const created = await api("POST", "/api/bots", { name, ...(section ? { section } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    }
  }, 60_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  it("refuses members", async () => {
    expect((await api("GET", BASE_PATH, undefined, ANA)).status).toBe(403);
    expect((await api("POST", `${BASE_PATH}/roles`, { name: "Sneaky", members: [ANA] }, ANA)).status).toBe(403);
  });

  it("shows each member only their department's bots once roles are set", async () => {
    expect(await botNames(ANA)).toEqual(expect.arrayContaining(["Deployer", "Helper", "Netbot"]));

    const devops = await api("POST", `${BASE_PATH}/roles`, { name: "DevOps", members: [ANA] });
    const infra = await api("POST", `${BASE_PATH}/roles`, { name: "Infra", members: [RAJ] });
    expect(devops.status, JSON.stringify(devops.body)).toBe(201);
    expect(infra.status).toBe(201);
    expect((await api("PUT", `${BASE_PATH}/departments`, { department: "DevOps", roles: [devops.body.value.id] })).status).toBe(200);
    expect((await api("PUT", `${BASE_PATH}/departments`, { department: "Infra", roles: [infra.body.value.id] })).status).toBe(200);

    const ana = await botNames(ANA);
    const raj = await botNames(RAJ);
    expect(ana).toContain("Deployer");
    expect(ana).not.toContain("Netbot");
    expect(raj).toContain("Netbot");
    expect(raj).not.toContain("Deployer");
    expect(ana).toContain("Helper");
    expect(await botNames(BOSS)).toEqual(expect.arrayContaining(["Deployer", "Helper", "Netbot"]));

    const netbot = (await api("GET", "/api/bots")).body.bots.find((bot: { name: string }) => bot.name === "Netbot");
    expect((await api("GET", `/api/bots/${netbot.id}`, undefined, ANA)).status).toBe(404);
  });

  it("follows a bot moved into another department", async () => {
    const helper = (await api("GET", "/api/bots")).body.bots.find((bot: { name: string }) => bot.name === "Helper");
    expect((await api("PATCH", `/api/bots/${helper.id}`, { section: "Infra" })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await botNames(ANA)).not.toContain("Helper");
    expect(await botNames(RAJ)).toContain("Helper");
  });

  it("gives bots back to everyone when a department's restriction is lifted", async () => {
    expect((await api("PUT", `${BASE_PATH}/departments`, { department: "Infra", roles: null })).status).toBe(200);
    expect(await botNames(ANA)).toEqual(expect.arrayContaining(["Helper", "Netbot"]));
  });

  it("records each change in the admin activity log", async () => {
    const activity = await api("GET", "/api/admin-activity");
    const actions = JSON.stringify(activity.body);
    expect(actions).toContain("department-access.role.create");
    expect(actions).toContain("department-access.department.update");
  });
});
