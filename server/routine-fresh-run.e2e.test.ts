import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("a scheduled routine keeps one visible conversation, and each run reads none of the runs before it", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-fresh-run-")), launchesPath = join(scratch, "launches.jsonl");
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_LAUNCHES: launchesPath }, undefined, undefined, undefined, undefined, { scripted: true });
  /** Whether the engine process behind a recorded turn was started on an earlier session. */
  const resumed = (turn: { pid: number }) => readFileSync(launchesPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .find((launch: { pid: number }) => launch.pid === turn.pid).argv.includes("--resume") as boolean;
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
    const { routine } = await api("POST", "/api/routines", { name: "Signup report", prompt: "Report new signups.", botId: bot.id, enabled: false,
      sameConversation: true, continuity: true, target: "bot", runOn: "maus", schedule: { type: "daily", weekdays: [0, 1, 2, 3, 4, 5, 6], time: "09:00" } });
    const runOnce = async (reply: string) => {
      writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply } }));
      const { run } = await api("POST", `/api/routines/${routine.id}/run`);
      await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id)?.status, { timeout: 20_000 }).toBe("completed");
      return { threadId: (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id).threadId as string, turn: evidence().at(-1), sent: JSON.stringify(evidence().at(-1)) };
    };
    const first = await runOnce("Run one found pelican-41 signups.");
    const before = evidence().length;
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply: "They came from the quokka-77 campaign." } }));
    await cli("send", "--bot", bot.id, "--task", first.threadId, "--text", "Where did the heron-12 ones come from?");
    await expect.poll(() => evidence().length, { timeout: 20_000 }).toBe(before + 1);
    await cli("wait", "--bot", bot.id, "--task", first.threadId, "--timeout", "20");
    // The person's own question, straight after a run, goes on in that run's session.
    expect(resumed(evidence().at(-1))).toBe(true);

    const second = await runOnce("Run two found 3 signups.");
    expect(second.threadId).toBe(first.threadId);
    // A new session: with continuity on, the last run's report as a short note, and nothing of the chat that followed it.
    expect(resumed(second.turn)).toBe(false);
    expect(second.sent).toContain("<previous-run");
    expect(second.sent).toContain("pelican-41");
    expect(second.sent).not.toContain("heron-12");
    expect(second.sent).not.toContain("quokka-77");
    // Nothing leaves the screen: both runs, the person's question, and a divider where the second run began.
    const lines = (await api("GET", `/api/threads/${first.threadId}/messages?limit=200`)).messages as any[];
    expect(JSON.stringify(lines)).toContain("heron-12");
    expect(lines.filter((line) => line.kind === "compaction" && line.compaction?.fresh)).toHaveLength(1);
    const prior = lines.findIndex((line) => (line.text ?? "").includes("quokka-77"));
    expect(prior).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex((line) => line.compaction?.fresh)).toBeGreaterThan(prior);
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }); }
}, 90_000);
