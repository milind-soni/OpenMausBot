import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import {
  enableOpenCodeSystemPlugin,
  openCodeSessionSystemFile,
  openCodeSystemPromptDir,
  openCodeSystemPromptDirFromEnv,
  openCodeSystemPromptPluginDir,
  openCodeSystemPromptSupported,
  openCodeTakesSystemPrompt,
  writeOpenCodeSessionSystem,
} from "./opencode-system.ts";

const here = dirname(fileURLToPath(import.meta.url));

interface ContextHook {
  (name: string, callback: (event: { sessionID?: string; system?: unknown[] }) => void): Promise<{ dispose(): Promise<void> }>;
}

describe("OpenCode system prompt route", () => {
  it("takes the system prompt only on released OpenCode versions whose plugin route is verified", () => {
    expect(openCodeSystemPromptSupported("2.3.1")).toBe(false);
    expect(openCodeSystemPromptSupported("2.3.2")).toBe(true);
    expect(openCodeSystemPromptSupported("opencode v2.4.6")).toBe(true);
    expect(openCodeSystemPromptSupported("1.19.4")).toBe(false);
    expect(openCodeSystemPromptSupported(undefined)).toBe(false);
    expect(openCodeTakesSystemPrompt({ agentInfo: { name: "OpenCode", version: "2.3.2" } })).toBe(true);
    expect(openCodeTakesSystemPrompt({ agentInfo: { name: "OpenCode", version: "2.3.1" } })).toBe(false);
    expect(openCodeTakesSystemPrompt({})).toBe(false);
    expect(openCodeSystemPromptPluginDir()).not.toBeNull();
  });

  it("writes a private per-session prompt file that updates when the standing instructions change", () => {
    const sessionId = `ses-system-test-${randomUUID()}`;
    const file = openCodeSessionSystemFile(openCodeSystemPromptDir("bot-system-test"), sessionId);
    try {
      writeOpenCodeSessionSystem(sessionId, "Standing rules.", "bot-system-test");
      expect(readFileSync(file, "utf8")).toBe("Standing rules.");
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      writeOpenCodeSessionSystem(sessionId, "Revised standing rules.", "bot-system-test");
      expect(readFileSync(file, "utf8")).toBe("Revised standing rules.");
      expect(openCodeSystemPromptDir("bot-a")).not.toBe(openCodeSystemPromptDir("bot-b"));
      expect(openCodeSystemPromptDir("../escape")).toBe(openCodeSystemPromptDir());
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("adds the plugin without replacing the person's config or plugins, and adds it once", () => {
    const env: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "fixture/model",
        permission: { bash: "ask" },
        provider: { fixture: { models: { model: {} } } },
        plugins: ["person-plugin", { package: "/person/plugin", options: { flag: true } }],
      }),
    };
    enableOpenCodeSystemPlugin(env);
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
    expect(config).toMatchObject({
      model: "fixture/model",
      permission: { bash: "ask" },
      provider: { fixture: { models: { model: {} } } },
    });
    expect(config.plugins).toEqual([
      "person-plugin",
      { package: "/person/plugin", options: { flag: true } },
      { package: openCodeSystemPromptPluginDir(), options: { directory: openCodeSystemPromptDir() } },
    ]);
    enableOpenCodeSystemPlugin(env);
    expect((JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as { plugins: unknown[] }).plugins).toHaveLength(3);
  });

  it("creates the config content when absent and leaves malformed or incompatible content alone", () => {
    const empty: Record<string, string | undefined> = {};
    enableOpenCodeSystemPlugin(empty);
    expect((JSON.parse(empty.OPENCODE_CONFIG_CONTENT ?? "{}") as { plugins: unknown[] }).plugins).toEqual([
      { package: openCodeSystemPromptPluginDir(), options: { directory: openCodeSystemPromptDir() } },
    ]);
    const malformed = { OPENCODE_CONFIG_CONTENT: "{not json" };
    enableOpenCodeSystemPlugin(malformed);
    expect(malformed.OPENCODE_CONFIG_CONTENT).toBe("{not json");
    const incompatible = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: "not-an-array", keep: true }) };
    enableOpenCodeSystemPlugin(incompatible);
    expect(JSON.parse(incompatible.OPENCODE_CONFIG_CONTENT)).toEqual({ plugins: "not-an-array", keep: true });
  });

  it("mounts only a prompt directory under OpenMausBot's own prompt root", () => {
    const env: Record<string, string | undefined> = {};
    enableOpenCodeSystemPlugin(env, "bot-system");
    expect(openCodeSystemPromptDirFromEnv(env)).toBe(openCodeSystemPromptDir("bot-system"));
    expect(openCodeSystemPromptDirFromEnv({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugins: [{ package: openCodeSystemPromptPluginDir(), options: { directory: "/tmp/elsewhere" } }],
      }),
    })).toBeNull();
  });

  it("appends the session's prompt as a system part for the model request", async () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-opencode-plugin-"));
    try {
      const plugin = await import(pathToFileURL(join(here, "opencode-system-prompt", "server.js")).href) as {
        default: {
          id: string;
          setup(ctx: { options?: { directory?: string }; session: { hook: ContextHook } }): Promise<void>;
        };
      };
      expect(plugin.default.id).toBe("openmausbot.system-prompt");
      let listener: ((event: { sessionID?: string; system?: unknown[] }) => void) | undefined;
      await plugin.default.setup({
        options: { directory },
        session: {
          hook: async (name, callback) => {
            expect(name).toBe("context");
            listener = callback;
            return { dispose: async () => {} };
          },
        },
      });
      const sessionId = "ses_plugin_test";
      writeFileSync(openCodeSessionSystemFile(directory, sessionId), "Standing rules.");
      const event = { sessionID: sessionId, system: [{ type: "text", text: "native" }] };
      listener!(event);
      expect(event.system).toEqual([{ type: "text", text: "native" }, { type: "text", text: "Standing rules." }]);

      const missing = { sessionID: "ses_missing", system: [{ type: "text", text: "native" }] };
      listener!(missing);
      expect(missing.system).toEqual([{ type: "text", text: "native" }]);

      writeFileSync(join(directory, "escape.txt"), "not for this session");
      const traversal = { sessionID: "../escape", system: [] };
      listener!(traversal);
      expect(traversal.system).toEqual([]);
      expect(existsSync(join(directory, "escape.txt"))).toBe(true);
    } finally {
      await removeTempDir(directory);
    }
  });
});
