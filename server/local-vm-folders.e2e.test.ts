import { existsSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { MANAGED_LABEL, perBotLocalVmTarget, TARGET_LABEL, WORKSPACE_LABEL } from "./container-computer.ts";
import { removeTempDir } from "./testing/cleanup.ts";

async function createBot(url: string) {
  const bots = url + "/api/bots";
  const created = await fetch(bots, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Retry" }),
  });
  expect(created.status).toBe(201);
  const { bot } = z.object({ bot: z.object({ id: z.string().min(1) }) }).parse(await created.json());
  return { target: perBotLocalVmTarget(bot.id), remove: () => fetch(bots + "/" + bot.id, { method: "DELETE" }) };
}

it("keeps the bot available to retry deletion when folder cleanup fails", async () => {
  const fixture = await launchVerificationServer();
  try {
    const { target, remove } = await createBot(fixture.info.url);
    const file = join(fixture.info.dataDir, "vm-homes", target.label + ".folders.json");
    mkdirSync(file, { recursive: true });
    expect((await remove()).ok).toBe(false);
    rmdirSync(file);
    expect(await (await remove()).json()).toEqual({ ok: true });
  } finally {
    await fixture.close();
  }
}, 60_000);

// The Docker stand-in uses a POSIX executable.
it.skipIf(process.platform === "win32")("checks a corrupt grant before removing the managed desktop", async () => {
  const bin = mkdtempSync(join(tmpdir(), "desktop-delete-"));
  onTestFinished(() => removeTempDir(bin));
  const removed = join(bin, "removed");
  const labels = join(bin, "labels.json");
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const action = process.argv[2];
if (action === "info" || action === "--version" || action === "version") console.log("Docker");
else if (action === "inspect" && !fs.existsSync(${JSON.stringify(removed)})) {
  const labels = JSON.parse(fs.readFileSync(${JSON.stringify(labels)}, "utf8"));
  console.log(JSON.stringify([{Config:{Labels:labels}}]));
} else if (action === "context") console.log("unix:///tmp/fixture.sock");
else if (action === "ps") process.exit(0);
else if (action === "rm") fs.writeFileSync(${JSON.stringify(removed)}, "removed");
else process.exit(1);
`, { mode: 0o700 });
  const fixture = await launchVerificationServer(process.env, undefined, {
    binDir: bin, host: "ssh://127.0.0.1:1", sshKey: join(bin, "unused"), staticDir: bin,
  });
  try {
    const { target, remove } = await createBot(fixture.info.url);
    writeFileSync(labels, JSON.stringify({ [MANAGED_LABEL]: "1", [WORKSPACE_LABEL]: "1", [TARGET_LABEL]: target.label }));
    const dir = join(fixture.info.dataDir, "vm-homes");
    mkdirSync(dir, { recursive: true });
    const home = join(dir, target.label.slice(0, 16));
    mkdirSync(home);
    const file = join(dir, target.label + ".folders.json");
    writeFileSync(file, "{");
    expect((await remove()).ok).toBe(false);
    expect(existsSync(removed)).toBe(false);
    expect(existsSync(home)).toBe(true);
    writeFileSync(file, JSON.stringify([{ path: join(bin, "gone"), identity: "old", editable: false }]));
    expect((await remove()).ok).toBe(true);
    expect(existsSync(removed)).toBe(true);
    expect(existsSync(home)).toBe(false);
    expect(existsSync(join(dir, target.label + ".cleanup-committed"))).toBe(false);
    expect(existsSync(join(dir, target.label + ".cleanup-pending"))).toBe(false);
  } finally {
    await fixture.close();
  }
}, 60_000);
