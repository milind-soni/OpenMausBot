import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it.skipIf(process.platform === "win32")("a conversation whose log's disk does not answer goes on, as do the others, and the server still ends when asked", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url } = fixture.info;
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const newBot = async (name: string) => (await cli("new-bot", "--name", name)).bot as { id: string; activeTaskId: string };
  const log = (bot: { activeTaskId: string }) => join(dataDir, "native", `${bot.activeTaskId}.ndjson`);
  const answered = async (bot: { id: string; activeTaskId: string }) => {
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "hello");
    await expect.poll(async () => {
      const { messages } = await (await fetch(`${url}/api/threads/${bot.activeTaskId}/messages?limit=20`)).json() as { messages: Array<{ role: string; kind: string }> };
      return messages.some((message) => message.role === "bot" && message.kind === "text");
    }, { timeout: 30_000 }).toBe(true);
  };
  try {
    const iris = await newBot("Iris"), juno = await newBot("Juno");
    execFileSync("mkfifo", [log(iris)]); // opening a pipe nobody reads never returns, as on such a disk
    await answered(iris);
    await answered(juno);
    await expect.poll(() => existsSync(log(juno)), { timeout: 10_000 }).toBe(true);

    const ended = new Promise((resolve) => fixture.child.once("exit", (_code, signal) => resolve(signal)));
    fixture.child.kill("SIGTERM");
    const late = new Promise((resolve) => setTimeout(resolve, hostTimeout(20_000), "still running"));
    expect(await Promise.race([ended, late])).toBe("SIGKILL");
  } finally {
    await fixture.close();
  }
}, hostTimeout(90_000));
