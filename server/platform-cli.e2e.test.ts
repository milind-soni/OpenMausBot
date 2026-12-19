import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createAdminClient, createPlatformClient } from "../packages/mausbot-sdk/src/index.ts";
import { runHeadless } from "./headless/main.ts";
import type { HeadlessIo } from "./headless/output.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const record = { subject: "staff-27", resource: "case-18" };

it("installs, rotates and disables a tenant with the platform command on the server's own machine; a remote provision leaves nothing", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "happy" });
  const { url } = fixture.info;
  const dir = mkdtempSync(join(tmpdir(), "omb-pcli-"));
  const cli = async (...argv: string[]) => {
    const lines: string[] = [];
    const io: HeadlessIo = { out: (text) => lines.push(text), err: (text) => lines.push(text), readStdin: async () => "" };
    return { code: await runHeadless([...argv, "--url", url], { io, env: {} }), all: lines.join("\n") };
  };
  const keysOf = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { endpoint: string; key: string; tenant: string };
  const botIds = async () => ((await (await fetch(url + "/api/bots?messages=0")).json()) as { bots: { id: string }[] }).bots.map((bot) => bot.id).sort();
  try {
    // From another machine, through a proxy: the admin route refuses, and the SDK removes the bot it made.
    const minted = await (await fetch(url + "/api/auth/pairing", { method: "POST", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ label: "SDK operator", scopes: ["admin", "client"] }) })).json() as { code: string };
    const paired = await (await fetch(url + "/api/auth/pair", { method: "POST", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ code: minted.code, label: "SDK operator" }) })).json() as { token: string };
    const proxied: typeof fetch = (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), "x-forwarded-for": "203.0.113.9" } });
    const remote = createAdminClient({ endpoint: url, token: paired.token, fetch: proxied });
    const before = await botIds();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(remote.bots.provision({ id: "north-sales", tenant: "north", name: "Piper" })).rejects.toMatchObject({ status: 403, code: "admin_origin_required" });
      expect(await botIds()).toEqual(before);
    }

    const first = join(dir, "north.json");
    const made = await cli("platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", first);
    expect(made.code, made.all).toBe(0);
    const keys = keysOf(first);
    expect(made.all).not.toContain(keys.key);
    expect(keys.tenant).toBe("north");
    const backend = createPlatformClient({ endpoint: keys.endpoint, token: keys.key, tenant: "north" });
    const run = await backend.send({ ...record, message: "Summarise my case" }, { idempotencyKey: "case-18-message-1" });
    await expect.poll(() => backend.get(run.id), { timeout: hostTimeout(40_000), interval: 150 }).toMatchObject({ status: "completed", reply: "hello from fake claude" });

    const second = join(dir, "north-rotated.json");
    expect((await cli("platform", "rotate", "north-sales", "--tenant", "north", "--out", second)).code).toBe(0);
    await expect(backend.list()).rejects.toMatchObject({ status: 401 });
    const rotated = createPlatformClient({ endpoint: keys.endpoint, token: keysOf(second).key, tenant: "north" });
    expect(await rotated.get(run.id)).toMatchObject({ status: "completed" });

    const off = await cli("platform", "disable", "north-sales", "--tenant", "north");
    expect(off.code, off.all).toBe(0);
    await expect(rotated.list()).rejects.toMatchObject({ status: 401 });
  } finally {
    await fixture.close();
    await removeTempDir(dir);
  }
}, hostTimeout(150_000));
