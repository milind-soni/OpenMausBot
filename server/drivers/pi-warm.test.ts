// A conversation's pi process kept between turns, discarded when its launch would change, and started ahead (prestart).
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { warmEngineKeys } from "./session-idle.ts";
import { PiDriver } from "./pi.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-pi-cli.ts");
const INSTANCE = "pi-warm-test";

interface Row { argv?: string[]; pid?: number; systemPrompt?: string | null; prompt?: { message: string }; rpc?: string; sessionPath?: string; launchModel?: unknown; tools?: string[] }

describe("PiDriver kept processes (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let dir: string;
  let dump: string;
  const rows = (): Row[] => readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const launches = () => rows().filter((row) => row.argv?.includes("-e"));
  const prompts = () => rows().filter((row) => row.prompt).map((row) => row.prompt!.message);

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    dir = mkdtempSync(join(tmpdir(), "omb-pi-warm-"));
    dump = join(dir, "dump.jsonl");
    instance = await PiDriver.create({ instanceId: INSTANCE, displayName: undefined, enabled: true, environment: { FAKE_PI_DUMP: dump }, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    recorder.stop();
    await instance.dispose();
    await removeTempDir(dir);
  });

  const turn = async (input: SendTurnInput) => {
    const { turnId } = await instance.adapter.sendTurn(input);
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const session = recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId);
    return { done, cursor: session?.type === "session.started" ? session.sessionId ?? undefined : undefined };
  };
  const split = { system: "Standing rules.\n\nMemory: quiet hours.", systemStable: "Standing rules.", systemVolatile: "Memory: quiet hours." };

  it("serves a conversation's later turns from the process its first turn started, with no setup before the prompt", async () => {
    const threadId = "warm-" + randomUUID();
    const first = await turn({ threadId, text: "first", model: "openai/gpt-4o", effort: "high", ...split });
    expect(warmEngineKeys()).toContain(`${INSTANCE}\0${threadId}`);
    const second = await turn({ threadId, text: "second", model: "openai/gpt-4o", effort: "high", resumeCursor: first.cursor, ...split });
    const third = await turn({ threadId, text: "third", model: "openai/gpt-4o", effort: "high", resumeCursor: first.cursor, ...split });
    expect([first.done, second.done, third.done]).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
    expect([second.cursor, third.cursor]).toEqual([first.cursor, first.cursor]);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]!.argv).toEqual(expect.arrayContaining(["--provider", "openai", "--model", "gpt-4o", "--thinking", "high", "--append-system-prompt"]));
    expect(launches()[0]!.systemPrompt).toBe("Standing rules.");
    expect(prompts()).toEqual(["Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: quiet hours.\n\nfirst", "second", "third"]);
    // Model, thinking level and session go on the command line: no RPC sets them up.
    expect(rows().some((row) => "setModel" in row || row.rpc)).toBe(false);
  });

  it("says at the turn's end which of the person's servers it could not start", async () => {
    await instance.dispose();
    recorder.stop();
    instance = await PiDriver.create({ instanceId: INSTANCE, displayName: undefined, enabled: true, environment: { FAKE_PI_DUMP: dump, FAKE_PI_MCP_FAILED: "wiki" }, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const wiki = { type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: {} };
    expect((await turn({ threadId: "failed-" + randomUUID(), text: "hi", integrations: { custom: { wiki, notes: wiki } } })).done, "a server that only lists a bad tool did start").toMatchObject({ ok: true, mcpFailed: ["wiki"] });
    expect((await turn({ threadId: "failed-" + randomUUID(), text: "hi" })).done).not.toHaveProperty("mcpFailed");
  });

  it.each([
    ["the model", { model: "ollama-cloud/glm-5.2" }],
    ["the thinking level", { effort: "low" as const }],
    ["the standing prompt", { systemStable: "Other rules.", system: "Other rules.\n\nMemory: quiet hours." }],
    ["the tool servers", { integrations: { composio: { command: "node", args: ["connector-proxy.js"], env: { KEY: "k" } } } }],
    ["the folder", { cwd: tmpdir() }],
  ])("starts a new process on the same session when %s changes", async (_what, change) => {
    const threadId = "discard-" + randomUUID();
    const first = await turn({ threadId, text: "first", model: "openai/gpt-4o", ...split });
    const second = await turn({ threadId, text: "second", model: "openai/gpt-4o", resumeCursor: first.cursor, ...split, ...change });
    expect(second.done).toMatchObject({ ok: true });
    expect(second.cursor).toBe(first.cursor);
    expect(launches()).toHaveLength(2);
    expect(rows().filter((row) => row.rpc)).toEqual([{ rpc: "launch-session", sessionPath: first.cursor }]);
    // The first process ended before the second opened the session.
    expect(() => process.kill(launches()[0]!.pid!, 0)).toThrow();
    await flushNativeLog(threadId);
    const log = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(log).toContain('"close":"launch contract changed","contractChanged":[');
  });

  it("keeps the process when only the team roster changed, and gives the new roster as a note", async () => {
    const threadId = "roster-" + randomUUID();
    const roster = (names: string) => ({ systemRoster: `Team: ${names}`, systemStable: `Standing rules.\nTeam: ${names}`, system: `Standing rules.\nTeam: ${names}`, systemVolatile: "" });
    const first = await turn({ threadId, text: "first", ...roster("Ada") });
    await turn({ threadId, text: "second", resumeCursor: first.cursor, ...roster("Ada, Bo") });
    expect(launches()).toHaveLength(1);
    expect(prompts()[1]).toContain("Team: Ada, Bo");
    expect(prompts()[1]).toMatch(/second$/);
  });

  it("does not keep a process for a stopped turn, a reset or a failed turn", async () => {
    const stopped = "stopped-" + randomUUID();
    const { turnId } = await instance.adapter.sendTurn({ threadId: stopped, text: "hi" });
    await recorder.until((event) => event.type === "session.started" && event.turnId === turnId);
    await instance.adapter.interruptTurn(stopped);
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(warmEngineKeys()).not.toContain(`${INSTANCE}\0${stopped}`);

    const reset = "reset-" + randomUUID();
    const first = await turn({ threadId: reset, text: "first" });
    const again = await turn({ threadId: reset, text: "over", resumeCursor: first.cursor, sessionReset: true });
    expect(again.cursor).not.toBe(first.cursor);
    // The stopped turn's process, then the reset conversation's two.
    expect(launches()).toHaveLength(3);
    expect(() => process.kill(launches()[1]!.pid!, 0)).toThrow();
    expect(rows().filter((row) => row.rpc)).toEqual([]);
  });

  it("starts a new process on the conversation's session when its kept one exited while idle", async () => {
    const threadId = "crashed-" + randomUUID();
    const first = await turn({ threadId, text: "first" });
    process.kill(launches()[0]!.pid!, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(warmEngineKeys()).not.toContain(`${INSTANCE}\0${threadId}`);
    const second = await turn({ threadId, text: "second", resumeCursor: first.cursor });
    expect(second.done).toMatchObject({ ok: true });
    expect(second.cursor).toBe(first.cursor);
    expect(launches()).toHaveLength(2);
  });

  it("ends kept processes on dispose", async () => {
    const threadId = "dispose-" + randomUUID();
    await turn({ threadId, text: "first" });
    const pid = launches()[0]!.pid!;
    expect(() => process.kill(pid, 0)).not.toThrow();
    await instance.dispose();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(warmEngineKeys()).not.toContain(`${INSTANCE}\0${threadId}`);
  });

  it("starts a conversation's process ahead of its first message, and the message takes it", async () => {
    const threadId = "prestart-" + randomUUID();
    const input = { threadId, text: "", model: "openai/gpt-4o", ...split };
    expect(await instance.adapter.prestart!.start(input, 30_000)).toBe(true);
    expect(instance.adapter.prestart!.ready(threadId)).toBe(true);
    expect(instance.adapter.prestart!.running(threadId)).toBe(true);
    const first = await turn({ ...input, text: "first" });
    expect(first.done).toMatchObject({ ok: true });
    expect(launches()).toHaveLength(1);
    expect(instance.adapter.prestart!.ready(threadId)).toBe(false);
    expect(prompts()).toEqual([expect.stringMatching(/first$/)]);
  });

  it("replaces a process started ahead when the message launches differently, and drops one never used", async () => {
    const threadId = "prestart-miss-" + randomUUID();
    expect(await instance.adapter.prestart!.start({ threadId, text: "", model: "openai/gpt-4o" }, 30_000)).toBe(true);
    await turn({ threadId, text: "first", model: "ollama-cloud/glm-5.2" });
    expect(launches()).toHaveLength(2);
    expect(() => process.kill(launches()[0]!.pid!, 0)).toThrow();

    const dropped = "prestart-drop-" + randomUUID();
    expect(await instance.adapter.prestart!.start({ threadId: dropped, text: "" }, 30_000)).toBe(true);
    const pid = launches().at(-1)!.pid!;
    instance.adapter.prestart!.drop(dropped);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(instance.adapter.prestart!.held(dropped)).toBe(false);
  });

  it.each(["browser", "composio", "composioOwn"] as const)("starts nothing ahead for a launch with %s, whose tools the harness lists only during a turn", async (name) => {
    const threadId = "prestart-listed-" + randomUUID();
    expect(await instance.adapter.prestart!.start({ threadId, text: "", integrations: { [name]: { command: "node", args: ["proxy.js"], env: {} } } }, 30_000)).toBe(false);
    expect(launches()).toHaveLength(0);
  });

  it("starts ahead with this computer, whose driver lists its tools without a turn", async () => {
    const threadId = "prestart-computer-" + randomUUID();
    expect(await instance.adapter.prestart!.start({ threadId, text: "", integrations: { localComputer: { command: "node", args: ["computer.js"], env: {}, scope: "local-computer" } } }, 30_000)).toBe(true);
    expect(launches()).toHaveLength(1);
  });

  it("gives a conversation its connected apps from the first message on, though an engine was asked to start ahead of it", async () => {
    // Like pi, this one loads its extension, and with it the tool servers, before it answers anything.
    const cli = join(dir, "pi.ts");
    writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const extension = process.argv.indexOf("-e") + 1, tools: string[] = [];
if (extension) {
  await (await import(pathToFileURL(process.argv[extension]!).href)).default({ registerTool: (tool: { name: string }) => tools.push(tool.name), on: () => {} });
  appendFileSync(process.env.FAKE_PI_DUMP!, JSON.stringify({ tools }) + "\\n");
}
await import(${JSON.stringify(pathToFileURL(FAKE_CLI).href)});
`, { mode: 0o755 });
    let turnRuns = false;
    const harness = createServer(async (request, response) => {
      const { id, method } = JSON.parse(Buffer.concat(await request.toArray()).toString()) as { id?: number; method: string };
      const listed = { tools: method === "tools/list" ? [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } }] : undefined };
      response.writeHead(turnRuns ? 200 : 401, { "content-type": "application/json" });
      response.end(JSON.stringify(turnRuns ? { jsonrpc: "2.0", id, result: listed } : { error: "unauthorized" }));
    }).listen(0, "127.0.0.1");
    await once(harness, "listening");
    await instance.dispose();
    recorder.stop();
    instance = await PiDriver.create({ instanceId: INSTANCE, displayName: undefined, enabled: true, environment: { FAKE_PI_DUMP: dump }, config: { cli, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    try {
      const composio = { command: process.execPath, args: [SPAWNED_PROXIES.connectors], env: { OMB_CONNECTOR_UPSTREAM_URL: `http://127.0.0.1:${(harness.address() as AddressInfo).port}` } };
      const input = { threadId: "prestart-apps-" + randomUUID(), text: "", integrations: { composio } };
      await instance.adapter.prestart!.start(input, 30_000);
      turnRuns = true;
      const first = await turn({ ...input, text: "first" });
      await turn({ ...input, text: "second", resumeCursor: first.cursor });
      let tools: string[] | undefined;
      expect(rows().flatMap((row) => {
        tools = row.tools ?? tools;
        return row.prompt ? [[row.prompt.message, tools]] : [];
      })).toEqual(["first", "second"].map((message) => [message, ["ask_user", "composio_composio_search_tools"]]));
    } finally {
      harness.closeAllConnections();
      harness.close();
    }
  });
});
