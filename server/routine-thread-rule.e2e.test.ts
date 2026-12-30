import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { STANDING_HEADING } from "../shared/standing-rules.ts";

it("a rule the person gives in a routine's conversation goes into the routine, so the next run is sent it", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const evidence = () => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    expect(response.ok, JSON.stringify(value)).toBe(true);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  try {
    const { bot } = await cli("new-bot", "--name", "Signup fixture");
    const instructions = "Open the fixture dashboard and report new signups.";
    const { routine } = await api("POST", "/api/routines", { name: "Signup report", prompt: instructions, botId: bot.id, enabled: false,
      sameConversation: true, target: "bot", runOn: "maus", schedule: { type: "daily", weekdays: [0, 1, 2, 3, 4, 5, 6], time: "09:00" } });
    const runOnce = async (reply: string) => {
      writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply } }));
      const { run } = await api("POST", `/api/routines/${routine.id}/run`);
      await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id)?.status, { timeout: 20_000 }).toBe("completed");
      return { threadId: (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id).threadId as string, sent: evidence().at(-1) };
    };
    const first = await runOnce("Three new signups.");
    expect(JSON.stringify(first.sent.system)).not.toContain("holds the runs of your automation");

    const rule = "Never count test accounts.";
    const before = evidence().length;
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [
      { tool: "trigger_info", arguments: { action: "list", trigger_id: routine.id } },
      { tool: "trigger", arguments: { action: "update", trigger_id: routine.id, instructions: `${instructions}\n${rule}` } },
    ], reply: "I added that to the Signup report automation." } }));
    await cli("send", "--bot", bot.id, "--task", first.threadId, "--text", `From now on: ${rule}`);
    await expect.poll(() => evidence().length, { timeout: 20_000 }).toBe(before + 1);
    await cli("wait", "--bot", bot.id, "--task", first.threadId, "--timeout", "20");
    const told = evidence().at(-1);
    expect(told.system).toContain(`holds the runs of your automation "Signup report" (trigger id ${routine.id})`);
    expect(told.system).toContain(`under a last line that reads "${STANDING_HEADING}"`);

    const second = await runOnce("Two new signups.");
    expect(second.threadId).toBe(first.threadId);
    expect(JSON.stringify(second.sent.prompt)).toContain(rule);
  } finally { await fixture.close(); }
}, 90_000);
