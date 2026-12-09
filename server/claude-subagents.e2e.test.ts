import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { waitForExit } from "./testing/cleanup.ts";

const root = join(import.meta.dirname, "..");
const secret = "sk-ant-abcdefghijklmnop";

it("persists parallel Claude subagents with parent links and redaction across a server restart", async () => {
  const parentEnv = { ...process.env, FAKE_CLAUDE_MODE: "subagents" };
  const session = await launchVerificationServer(parentEnv, undefined, undefined, undefined, undefined, { scripted: false });
  let restarted: ChildProcess | undefined;
  try {
    const { url, dataDir } = session.info;
    const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
    const bot = (await control("new-bot", "--name", "Parent")).bot as any;
    const threadId = bot.activeTaskId as string;
    await control("send", "--bot", bot.id, "--text", "inspect and plan");
    expect(await control("wait", "--bot", bot.id, "--timeout", "40")).toMatchObject({ status: "settled" });

    const read = async () => {
      const response = await fetch(`${url}/api/threads/${threadId}/messages?limit=100`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { messages: any[] }).messages;
    };
    const check = (messages: any[]) => {
      const children = messages.filter((message) => message.kind === "subagent");
      expect(children).toHaveLength(2);
      expect(children[0]).toMatchObject({
        turnId: expect.any(String),
        subagent: {
          agentId: "task-explore", parentItemId: "task-explore", description: "Inspect the code", subagentType: "Explore", model: "haiku",
          status: "done", output: "CHILD_ONE_REPORT", usage: { input: 12, output: 5, cachedInput: 2 },
          entries: [{ kind: "text", text: "CHILD_ONE_TEXT" }, { kind: "tool", itemId: "child-bash", name: "Bash", ok: true }],
        },
      });
      expect(children[1]).toMatchObject({ subagent: { agentId: "task-plan", parentItemId: "task-plan", status: "failed", output: "CHILD_TWO_FAILURE" } });
      expect(messages.filter((message) => message.kind === "activity" && ["Agent", "Task"].includes(message.tool?.name)).map((message) => message.tool.itemId))
        .toEqual(["task-explore", "task-plan"]);
      const parentText = messages.filter((message) => message.kind === "text" && message.role === "bot").map((message) => message.text);
      expect(parentText.at(-1)).toBe("Parent answer.");
      expect(parentText.every((text) => !/CHILD_(?:ONE|TWO)/.test(text))).toBe(true);
      expect(JSON.stringify(messages)).not.toContain(secret);
    };
    check(await read());
    const events = readFileSync(join(dataDir, "events", `${threadId}.ndjson`), "utf8");
    expect(events).toContain("subagent.started");
    expect(events).toContain("subagent.updated");
    expect(events).toContain("subagent.completed");
    expect(events).not.toContain(secret);
    expect(readFileSync(join(dataDir, "native", `${threadId}.ndjson`), "utf8")).not.toContain(secret);

    await waitForExit(session.child, { signal: "SIGTERM" });
    const environment = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(session.info.logPath, "a", 0o600);
    restarted = spawn(process.execPath, verificationServerArgs(environment), { cwd: root, env: environment, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => {
      const child = restarted;
      if (!child) return false;
      if (child.exitCode !== null) throw new Error("restarted fixture exited");
      try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    check(await read());
  } finally {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await session.close();
  }
}, hostTimeout(90_000));
