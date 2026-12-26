import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it.skipIf(process.platform === "win32")("a conversation whose log's disk does not answer goes on, as do the others, also after a backup, and the server still ends when asked", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url } = fixture.info;
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const newBot = async (name: string) => (await cli("new-bot", "--name", name)).bot as { id: string; activeTaskId: string };
  const log = (bot: { activeTaskId: string }) => join(dataDir, "native", `${bot.activeTaskId}.ndjson`);
  const answers = async (bot: { activeTaskId: string }) => {
    const { messages } = await (await fetch(`${url}/api/threads/${bot.activeTaskId}/messages?limit=20`)).json() as { messages: Array<{ role: string; kind: string }> };
    return messages.filter((message) => message.role === "bot" && message.kind === "text").length;
  };
  const answered = async (bot: { id: string; activeTaskId: string }) => {
    const before = await answers(bot);
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "hello");
    await expect.poll(() => answers(bot), { timeout: 30_000 }).toBeGreaterThan(before);
  };
  const backUp = () => fetch(`${url}/api/workspace-backup/export`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "a password for the test" }),
  });
  try {
    const iris = await newBot("Iris"), juno = await newBot("Juno");
    execFileSync("mkfifo", [log(iris)]); // opening a pipe nobody reads never returns, as on such a disk
    await answered(iris);
    await answered(juno);
    await expect.poll(() => existsSync(log(juno)), { timeout: 10_000 }).toBe(true);

    // The backup can't read that log either, but it says so instead of holding the workspace for good.
    let backup: Response;
    await expect.poll(async () => (backup = await backUp()).status, { timeout: 60_000 }).not.toBe(409);
    expect(backup!.ok, await backup!.text()).toBe(false);
    await answered(juno);

    const ended = new Promise((resolve) => fixture.child.once("exit", (_code, signal) => resolve(signal)));
    fixture.child.kill("SIGTERM");
    const late = new Promise((resolve) => setTimeout(resolve, hostTimeout(20_000), "still running"));
    expect(await Promise.race([ended, late])).toBe("SIGKILL");
  } finally {
    await fixture.close();
  }
}, hostTimeout(90_000));
