// The isolated fake-engine fixture with a stand-in enterprise layer granting `budgets` and `billing`, and a scripted coordinator reply.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";

describe("spend cap inside a one-on-one goal", () => {
  let session: VerificationServer;
  let layerDir: string;

  beforeEach(async () => {
    layerDir = mkdtempSync(join(tmpdir(), "omb-fake-layer-solo-goal-"));
    mkdirSync(join(layerDir, "server"));
    writeFileSync(join(layerDir, "server", "index.js"), 'export async function register() { return { customer: "Fixture Co", features: ["budgets", "billing"], expiresAt: "2099-01-01" }; }\n');
    session = await launchVerificationServer({
      ...process.env,
      // Every invocation replays index 0, so an accidental retry would price another turn.
      FAKE_CLAUDE_REPLIES: JSON.stringify([
        'Half done.\n<openmaus-goal>{"status":"continue","next":"Solo","instruction":"Finish the thing","detail":"Half done"}</openmaus-goal>',
      ]),
    }, undefined, undefined, undefined, { dir: layerDir, licenseKey: "fixture-key" });
  }, 60_000);

  afterEach(async () => {
    console.info(JSON.stringify(session.info));
    await session.close();
    await removeTempDir(layerDir);
  });

  const control = (args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const api = (path: string, init: RequestInit = {}) => fetch(`${session.info.url}${path}`, init);
  const put = (body: unknown) => api("/api/config", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("ends a capped one-on-one goal as blocked with the cap detail, without retrying the refusal", async () => {
    expect((await put({
      budgets: { monthlyUsd: 0.01, warnAtPercent: 50 },
      billing: { currency: "USD", prices: { default: { inputPerMillion: 1000, outputPerMillion: 2000 } } },
    })).status).toBe(200);
    const { bot } = (await control(["new-bot", "--name", "Solo"])) as { bot: { id: string } };
    const threadId = ((await (await api("/api/bots?messages=0")).json()) as any).bots.find((b: any) => b.id === bot.id).threadId as string;

    const sent = await api(`/api/bots/${encodeURIComponent(bot.id)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "finish the thing", mode: "goal", threadId: threadId }),
    });
    expect(sent.status).toBe(202);

    let card: any;
    await expect.poll(async () => {
      const page = (await (await api(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`)).json()) as any;
      card = page.messages.find((m: any) => m.kind === "goal.run");
      return card?.goalRun.status;
    }, { timeout: 30_000 }).toBe("blocked");
    expect(card.goalRun.detail).toContain("monthly spend limit");
    expect(card.goalRun.turnCount).toBe(1);

    const page = (await (await api(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`)).json()) as any;
    expect(page.messages.filter((m: any) => m.role === "bot" && m.kind === "activity" && /reached its monthly spend limit/i.test(m.tool?.name ?? ""))).toHaveLength(1);
    expect(page.messages.some((m: any) => /retrying once/i.test(m.tool?.name ?? ""))).toBe(false);

    const usage = (await (await api("/api/usage")).json()) as any;
    expect(usage.budget).toMatchObject({ monthlyUsd: 0.01, exceeded: true });
    expect(usage.total.turns).toBe(1);
  }, 150_000);
});
