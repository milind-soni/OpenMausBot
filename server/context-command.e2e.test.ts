import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";
import { splitLaunchNote } from "./testing/launch-note.ts";

it.skipIf(process.platform === "win32")("routes the operator's lookup to just the granted bot and room after restart", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-context-turn-"));
  const prompts = join(scratch, "prompts.jsonl");
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_PROMPTS: prompts });
  const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  const api = async <T = unknown>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return response.json() as Promise<T>;
  };
  const sent = (): string[] => {
    try {
      return readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { message?: { content?: unknown } } | string)
        // a new session's first message carries the volatile half of the instructions ahead of the person's words
        .map((prompt) => splitLaunchNote(prompt).prompt)
        // a stream-json user message: plain text, or text blocks beside images
        .map((prompt) => {
          const content = typeof prompt === "string" ? prompt : prompt.message?.content;
          if (typeof content === "string") return content;
          return Array.isArray(content) ? content.map((block: { text?: string }) => block.text ?? "").join("") : JSON.stringify(prompt);
        });
    } catch {
      return [];
    }
  };
  const promptWith = (marker: string) => sent().find((prompt) => prompt.includes(marker));
  let server: ChildProcess | undefined;
  const stop = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  };
  try {
    const create = async (name: string) => (await api<{ bot: WireBot }>("/api/bots", "POST", { name }, 201)).bot;
    const bot = await create("Reader");
    const mate = await create("Peer");
    const { group } = await api<{ group: { id: string } }>("/api/groups", "POST", {
      name: "Shared", memberIds: [bot.id, mate.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    }, 201);
    await stop(fixture.child);
    const env = verificationServerEnvironment({ FAKE_CLAUDE_PROMPTS: prompts }, fixture.info.dataDir, Number(new URL(fixture.info.url).port));
    const lookup = (tag: string) => [process.execPath, "-e", "console.log('" + tag + "')"];
    env.OMB_CONTEXT_COMMANDS = JSON.stringify({ [bot.id]: { direct: lookup("private-result"), rooms: { [group.id]: lookup("shared-result") } } });
    server = spawn(process.execPath, verificationServerArgs(env), { env, stdio: "ignore" });
    await expect.poll(async () => fetch(fixture.info.url + "/api/bots").then(r => r.ok).catch(() => false), { timeout: 25000 }).toBe(true);
    for (const target of [bot, mate]) {
      const message = "Look up coffee for " + target.name;
      await control("send", "--bot", target.id, "--task", target.threadId, "--text", message);
      expect(await control("wait", "--bot", target.id, "--task", target.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
      const prompt = promptWith(message);
      expect(prompt).toBeDefined();
      expect(prompt?.includes("private-result")).toBe(target.id === bot.id);
      expect(prompt).not.toContain("shared-result");
    }
    const text = "Look up tea for everyone";
    await api(`/api/groups/${group.id}/messages`, "POST", { text }, 202);
    await expect.poll(() => promptWith(text), { timeout: 20000 }).toContain("shared-result");
    expect(promptWith(text)).not.toContain("private-result");
  } finally {
    if (server) await stop(server);
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120000);
