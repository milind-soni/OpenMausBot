import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";

it("a bot's turn reads its accounts' usage limits through its own capability, and nothing else may", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-engine-limits-"));
  const gate = join(folder, "finish");
  // The plan's usage as the CLI's get_usage answers it: the only way it is read.
  const planUsage = { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 25, resets_at: "2026-12-17T20:00:00.000Z" }, seven_day: { utilization: 40, resets_at: null } } };
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_PLAN_USAGE: JSON.stringify(planUsage) });
  try {
    const request = (path: string, init: RequestInit = {}) => fetch(fixture.info.url + path, { ...init, headers: { "content-type": "application/json", origin: fixture.info.url, ...init.headers } });
    const { bot } = await (await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scout" }) })).json() as { bot: { id: string; threadId: string } };
    await runControlOmb(["send", "--bot", bot.id, "--task", bot.threadId, "--text", "How much Claude is left?", "--url", fixture.info.url]);
    let token = "";
    await expect.poll(() => {
      try { token = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN; } catch { return false; }
      return Boolean(token);
    }, { timeout: 15_000 }).toBe(true);

    expect((await request("/api/internal/engine-limits", { headers: { authorization: "Bearer wrong" } })).status).toBeGreaterThanOrEqual(400);
    const answer = await request("/api/internal/engine-limits", { headers: { authorization: `Bearer ${token}` } });
    expect(answer.status).toBe(200);
    const { text } = await answer.json() as { text: string };
    const accounts = JSON.parse(text).accounts as Array<{ engine: string; status: string; plan?: string; windows: Array<{ usedPercent: number }>; why?: string }>;
    const claude = accounts.find((account) => account.engine === "claudeAgent");
    expect(claude, text).toMatchObject({ status: "ok", plan: "max" });
    expect(claude!.windows.map((window) => window.usedPercent), text).toEqual([25, 40]);
    writeFileSync(gate, "finish");
  } finally {
    await fixture.close();
    await removeTempDir(folder);
  }
});
