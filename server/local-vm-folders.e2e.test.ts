import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { perBotLocalVmTarget } from "./container-computer.ts";

it("keeps the bot available to retry deletion when folder cleanup fails", async () => {
  const fixture = await launchVerificationServer();
  try {
    const bots = fixture.info.url + "/api/bots";
    const created = await fetch(bots, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Retry" }),
    });
    expect(created.status).toBe(201);
    const { bot } = z.object({ bot: z.object({ id: z.string().min(1) }) }).parse(await created.json());
    const file = join(fixture.info.dataDir, "vm-homes", perBotLocalVmTarget(bot.id).label + ".folders.json");
    mkdirSync(file, { recursive: true });
    const remove = () => fetch(bots + "/" + bot.id, { method: "DELETE" });
    expect((await remove()).ok).toBe(false);
    rmdirSync(file);
    expect(await (await remove()).json()).toEqual({ ok: true });
  } finally {
    await fixture.close();
  }
}, 60_000);
