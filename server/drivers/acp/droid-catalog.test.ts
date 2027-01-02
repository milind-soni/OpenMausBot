import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { parseDroidHelpModels } from "./droid-catalog.ts";
import { DroidAgentDriver } from "./droid.ts";

const FAKE_CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));

// Trimmed from `droid exec --help`, droid 1.27.0.
const HELP = `Usage: droid exec [options] [prompt]

Options:
  -m, --model <id>            Model ID to use (default: claude-opus-5-5)
  -r, --reasoning-effort <level>  Reasoning effort (defaults per model)

Available Models:
  auto                         Auto Model
  claude-opus-5-5              Opus 5.5 (default)
  claude-sonnet-5              Sonnet 5
  gemini-3.5-flash             Gemini 3.5 Flash
  minimax-m2.7                 MiniMax M2.7 [Deprecated]

Model details:
  - Auto Model: supports reasoning: No; supported: [none]; default: none
  - Opus 5.5: supports reasoning: Yes; supported: [low, medium, high, xhigh, max]; default: medium
  - Sonnet 5: supports reasoning: Yes; supported: [off, low, medium, high, xhigh, max]; default: high
  - Gemini 3.5 Flash: supports reasoning: Yes; supported: [minimal, low, medium, high]; default: high
  - MiniMax M2.7 [Deprecated]: supports reasoning: Yes; supported: [high]; default: high

Pinning the Latest Model:
  Any model flag (-m/--model, --spec-model, --worker-model, --validator-model) also accepts a
`;

const levels = (...ids: string[]) =>
  ids.map((id) => ({ id, label: id === "xhigh" ? "Extra high" : `${id[0].toUpperCase()}${id.slice(1)}` }));

describe("droid built-in catalog", () => {
  const temps: string[] = [];
  const scratch = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
  };
  afterEach(async () => {
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_MODELS;
    delete process.env.FAKE_ACP_VARIANTS;
    delete process.env.FAKE_ACP_SESSION_MODELS;
    await Promise.all(temps.splice(0).map(removeTempDir));
  });

  it("lists every model `droid exec --help` names, with its own effort levels", () => {
    expect(parseDroidHelpModels(HELP)).toEqual({
      default: "claude-opus-5-5",
      options: [
        { id: "auto", label: "Auto Model" },
        { id: "claude-opus-5-5", label: "Opus 5.5", variants: levels("low", "medium", "high", "xhigh", "max") },
        { id: "claude-sonnet-5", label: "Sonnet 5", variants: levels("off", "low", "medium", "high", "xhigh", "max") },
        { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", variants: levels("minimal", "low", "medium", "high") },
        { id: "minimax-m2.7", label: "MiniMax M2.7 [Deprecated]", variants: levels("high") },
      ],
    });
  });

  it("has no catalog for help without a model list", () => {
    expect(parseDroidHelpModels("Usage: droid exec [options] [prompt]\n")).toBeNull();
    expect(parseDroidHelpModels("")).toBeNull();
  });

  it.each(["signed out", "no session models"])("offers help and custom models first when %s", async (state) => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = scratch("omb-droid-catalog-");
    writeFileSync(join(home, "help.txt"), HELP);
    mkdirSync(join(home, ".factory"));
    writeFileSync(
      join(home, ".factory", "settings.json"),
      JSON.stringify({ customModels: [{ id: "custom:Local-0", displayName: "Local" }] }),
    );
    const instance = await DroidAgentDriver.create({
      instanceId: state === "signed out" ? "droid-cli-catalog" : "droid-empty-session",
      displayName: undefined,
      environment: {
        HOME: home, USERPROFILE: home, FAKE_DROID_HELP: join(home, "help.txt"),
        ...(state === "signed out" ? {} : { FACTORY_API_KEY: "test" }),
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.options.map((o) => o.id)).toEqual([
        "custom:Local-0", "auto", "claude-opus-5-5", "claude-sonnet-5", "gemini-3.5-flash", "minimax-m2.7",
      ]);
      expect(instance.models.default).toBe("custom:Local-0");
      expect(instance.models.options.find((o) => o.id === "claude-sonnet-5")?.variants?.map((v) => v.id))
        .toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
      expect(instance.adapter.capabilities.modelVariants).toBe(true);
    } finally {
      await instance.dispose();
    }
  });

  it("adds signed-in session models missing from help without replacing effort levels or exposing local injections", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = scratch("omb-droid-session-");
    writeFileSync(join(home, "help.txt"), HELP);
    const instance = await DroidAgentDriver.create({
      instanceId: "droid-session-catalog",
      displayName: undefined,
      environment: {
        HOME: home, USERPROFILE: home, FACTORY_API_KEY: "test",
        FAKE_DROID_HELP: join(home, "help.txt"),
        FAKE_ACP_SESSION_MODELS: "claude-sonnet-5|Sonnet,claude-haiku-5-5|Haiku 5.5,custom:openmausbot-local|Local",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      const options = instance.models.options;
      expect(options).toContainEqual({ id: "claude-haiku-5-5", label: "Haiku 5.5" });
      expect(options.filter((o) => o.id === "claude-sonnet-5")).toEqual([
        { id: "claude-sonnet-5", label: "Sonnet 5", variants: levels("off", "low", "medium", "high", "xhigh", "max") },
      ]);
      expect(options.some((o) => o.id.startsWith("custom:"))).toBe(false);
      expect(instance.models.default).toBe("claude-opus-5-5");
    } finally {
      await instance.dispose();
    }
  });

  it("keeps a usable list when the CLI cannot answer its help", async () => {
    ensureDirs();
    const home = scratch("omb-droid-nocli-");
    const instance = await DroidAgentDriver.create({
      instanceId: "droid-no-cli",
      displayName: undefined,
      environment: { HOME: home, USERPROFILE: home },
      enabled: true,
      config: { cli: join(home, "missing-droid"), fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.options.length).toBeGreaterThan(0);
      expect(instance.models.default).toBe("claude-opus-5");
    } finally {
      await instance.dispose();
    }
  });

  it("switches the model through its config option, then sends the picked effort as reasoning_effort", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const dump = join(scratch("omb-droid-effort-"), "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    // The session starts on Opus 5.5, which has no "off"; Sonnet 5 has it.
    process.env.FAKE_ACP_MODELS = "claude-opus-5-5,claude-sonnet-5";
    process.env.FAKE_ACP_VARIANTS = JSON.stringify({
      "claude-opus-5-5": { id: "reasoning_effort", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }] },
      "claude-sonnet-5": { id: "reasoning_effort", currentValue: "high", options: [{ value: "off" }, { value: "high" }] },
    });
    const instance = await DroidAgentDriver.create({
      instanceId: "droid-effort",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-droid-effort", text: "go", model: "claude-sonnet-5", variant: "off" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8"))).toEqual([
        {
          method: "session/set_config_option",
          params: { sessionId: "fake-acp-session", configId: "model", value: "claude-sonnet-5" },
        },
        { method: "session/set_mode", params: { sessionId: "fake-acp-session", modeId: "normal" } },
        {
          method: "session/set_config_option",
          params: { sessionId: "fake-acp-session", configId: "reasoning_effort", value: "off" },
        },
      ]);
    } finally {
      await instance.dispose();
    }
  });
  const runDroidTurn = async (id: string, model: string) => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const dump = join(scratch(`omb-droid-${id}-`), "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    const instance = await DroidAgentDriver.create({
      instanceId: `droid-${id}`,
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: `t-droid-${id}`, text: "go", model });
      const end = await recorder.until((e) => e.type === "turn.completed" || e.type === "runtime.error");
      return { end, calls: JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) };
    } finally {
      await instance.dispose();
    }
  };

  it("switches models without an effort through the config option the session offers", async () => {
    process.env.FAKE_ACP_MODELS = "claude-opus-5-5,claude-sonnet-5";
    const { end, calls } = await runDroidTurn("no-effort", "claude-sonnet-5");
    expect(end.type).toBe("turn.completed");
    expect(calls).toContainEqual({
      method: "session/set_config_option",
      params: { sessionId: "fake-acp-session", configId: "model", value: "claude-sonnet-5" },
    });
  });

  it("runs a picked model on a CLI that only offers session/set_model", async () => {
    process.env.FAKE_ACP_SESSION_MODELS = "claude-opus-5-5|Opus 5.5,claude-sonnet-5|Sonnet 5";
    const { end, calls } = await runDroidTurn("legacy", "claude-sonnet-5");
    expect(end.type).toBe("turn.completed");
    expect(calls).toContainEqual({ method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "claude-sonnet-5" } });
  });

  it("runs a picked model on a CLI that lists no models", async () => {
    const { end, calls } = await runDroidTurn("unlisted", "claude-sonnet-5");
    expect(end.type).toBe("turn.completed");
    expect(calls).toContainEqual({ method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "claude-sonnet-5" } });
  });
});
