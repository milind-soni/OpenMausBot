import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { CHILD_REPORT, LATE_CHILD_REPORT, claudeSubagentReports } from "./testing/claude-subagent-fixture.ts";

it("publishes only the parent reply when native workers return long and late reports", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-child-chat-")), path = join(scratch, "frames.json");
  writeFileSync(path, JSON.stringify(claudeSubagentReports()));
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_EXTRA_FRAMES: path });
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const get = async (route: string) => (await fetch(url + route, { headers: { origin: url }, signal: AbortSignal.timeout(10_000) })).json() as Promise<any>;
  try {
    const created = await control("new-bot", "--name", "Coordinator fixture");
    const bot = (await get("/api/bots")).bots.find((entry: any) => entry.id === created.bot.id);
    const initialIds = new Set((await get(`/api/threads/${bot.threadId}/messages?limit=100`)).messages.map((message: any) => message.id));
    await control("send", "--bot", bot.id, "--text", "Give a brief answer.");
    expect(await control("wait", "--bot", bot.id, "--timeout", "30")).toMatchObject({ status: "settled" });
    const logPath = join(dataDir, "native", `${bot.threadId}.ndjson`);
    await expect.poll(() => existsSync(logPath) && readFileSync(logPath, "utf8").includes(LATE_CHILD_REPORT)).toBe(true);
    const body = await get(`/api/threads/${bot.threadId}/messages?limit=100`);
    const replies = body.messages.filter((message: any) => message.role === "bot" && message.kind === "text" && !initialIds.has(message.id));
    expect(replies).toHaveLength(1);
    expect(replies.map((message: any) => message.text)).toEqual(["hello from fake claude"]);
    expect(JSON.stringify(body.messages)).not.toContain(CHILD_REPORT);
    const native = readFileSync(logPath, "utf8");
    expect(native).toContain(CHILD_REPORT); expect(native).toContain(LATE_CHILD_REPORT);
    console.info(JSON.stringify({ fixtureUrl: url, serverLog: fixture.info.logPath, reportsReplayed: 5, internalWords: 9000, publicReplies: replies.length, nativeDiagnosticsRetained: true }));
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }); }
}, 60_000);
