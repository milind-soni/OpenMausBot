import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { ModelCatalog } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";
import {
  openCodeSessionSystemFile,
  openCodeSystemPromptDir,
  openCodeSystemPromptPluginDir,
} from "./opencode-system.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const CATALOG: ModelCatalog = { default: "opencode/big-pickle", options: [{ id: "opencode/big-pickle", label: "Big Pickle" }] };

const promptBlocks = (dump: string) =>
  JSON.parse(readFileSync(`${dump}.prompt.json`, "utf8")) as Array<{ type: string; text: string }>;

describe("OpenCode system prompt delivery", () => {
  it("holds the stable system prompt in the plugin file, keeps volatile context in the turn, and updates on a revised prompt", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-system-"));
    const dump = join(scratch, "env.json");
    const sessionId = `ses-system-${randomUUID()}`;
    const systemFile = openCodeSessionSystemFile(openCodeSystemPromptDir("bot-system"), sessionId);
    const driver = createOpenCodeDriver(async () => CATALOG);
    const instance = await driver.create({
      instanceId: `opencode-system-${randomUUID()}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump, FAKE_ACP_DUMP_PROMPT: "1",
        FAKE_ACP_AGENT_NAME: "OpenCode", FAKE_ACP_VERSION: "opencode v2.3.2", FAKE_ACP_AGENT_VERSION: "2.3.2", FAKE_ACP_SESSION_ID: sessionId,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { bash: "ask" } }),
      },
    });
    const recorder = recordEvents(instance.adapter);
    const threadId = `t-system-${randomUUID()}`;
    const rules = "Standing rules.";
    const roster = "\nTeam roster: Alice.";
    const memory = "\n\nMemory: concise.";
    const send = async (text: string, system: string, stable: string, volatile: string, rosterText?: string, resumeCursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId, botId: "bot-system", text, model: "opencode/big-pickle", approvalMode: "ask", ...(resumeCursor ? { resumeCursor } : {}),
        system, systemStable: stable, systemVolatile: volatile, ...(rosterText === undefined ? {} : { systemRoster: rosterText }),
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    };
    try {
      await send("first", rules + roster + memory, rules + roster, memory, roster);
      expect(promptBlocks(dump)[0]).toEqual({ type: "text", text: "first" });
      expect(promptBlocks(dump)[1]?.text).toContain("Memory: concise.");
      expect(promptBlocks(dump)[1]?.text).toContain("Team roster: Alice.");
      expect(promptBlocks(dump).every((block) => !block.text.includes(rules))).toBe(true);
      expect(readFileSync(systemFile, "utf8")).toBe(rules);

      const env = (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
        permission?: unknown;
        plugins?: Array<{ package?: string; options?: { directory?: string } }>;
      };
      expect(config.permission).toEqual({ bash: "ask" });
      expect(config.plugins).toContainEqual({
        package: openCodeSystemPromptPluginDir(),
        options: { directory: openCodeSystemPromptDir("bot-system") },
      });
      expect(env.OPENCODE_PERMISSION).toBeDefined();

      await send("second", rules + roster + memory, rules + roster, memory, roster, sessionId);
      expect(promptBlocks(dump)).toEqual([{ type: "text", text: "second" }]);
      expect(readFileSync(systemFile, "utf8")).toBe(rules);

      await send("third", `Revised rules.${memory}`, "Revised rules.", memory, undefined, sessionId);
      expect(promptBlocks(dump)[0]).toEqual({ type: "text", text: "third" });
      expect(promptBlocks(dump).slice(1).map((block) => block.text).join("\n")).toContain("Memory: concise.");
      expect(promptBlocks(dump).every((block) => !block.text.includes("Revised rules.") && !block.text.includes(rules))).toBe(true);
      expect(readFileSync(systemFile, "utf8")).toBe("Revised rules.");
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(systemFile, { force: true });
      await removeTempDir(scratch);
    }
  }, 30_000);

  it("keeps the full system prompt in the user text for an OpenCode version with no verified system route", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-fallback-"));
    const dump = join(scratch, "env.json");
    const sessionId = `ses-fallback-${randomUUID()}`;
    const systemFile = openCodeSessionSystemFile(openCodeSystemPromptDir("bot-fallback"), sessionId);
    const driver = createOpenCodeDriver(async () => CATALOG);
    const instance = await driver.create({
      instanceId: `opencode-fallback-${randomUUID()}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump, FAKE_ACP_DUMP_PROMPT: "1",
        FAKE_ACP_AGENT_NAME: "OpenCode", FAKE_ACP_VERSION: "opencode v2.3.1", FAKE_ACP_AGENT_VERSION: "2.3.1", FAKE_ACP_SESSION_ID: sessionId,
      },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: `t-fallback-${randomUUID()}`, botId: "bot-fallback", text: "hello", model: "opencode/big-pickle", approvalMode: "ask",
        system: "Standing rules.\n\nMemory: concise.", systemStable: "Standing rules.", systemVolatile: "\n\nMemory: concise.",
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(promptBlocks(dump)[0]).toEqual({ type: "text", text: "Standing rules.\n\nMemory: concise.\n\nhello" });
      expect(existsSync(systemFile)).toBe(false);
      const env = (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
      expect((JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as { plugins?: unknown }).plugins).toBeUndefined();
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(systemFile, { force: true });
      await removeTempDir(scratch);
    }
  }, 30_000);
});
