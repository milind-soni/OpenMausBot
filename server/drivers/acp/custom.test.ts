import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { CustomAcpDriver } from "./custom.ts";
import type { AcpConfig } from "./core.ts";
import { removeTempDir } from "../../testing/cleanup.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

describe("CustomAcpDriver config", () => {
  it("teaches instead of ENOENT when the command is missing or blank", async () => {
    expect(() => CustomAcpDriver.decodeConfig({})).toThrow(/Set CLI|config\.json/);
    expect(() => CustomAcpDriver.decodeConfig({ cli: "   " })).toThrow(/<your-agent> acp/);
    await expect(
      CustomAcpDriver.create({
        instanceId: "custom-blank",
        displayName: undefined,
        environment: {},
        enabled: true,
        config: CustomAcpDriver.defaultConfig(),
      }),
    ).rejects.toThrow(/<your-agent> acp/);
  });

  it("keeps a real command verbatim, wrapper strings included", () => {
    expect(CustomAcpDriver.decodeConfig({ cli: "fx acp", fullAuto: true })).toMatchObject({
      cli: "fx acp",
      fullAuto: true,
    });
  });

  it("preserves the version command and steer while still requiring a launch command", () => {
    const config = { cli: "fx acp", versionCommand: " fx --version ", steer: true };
    expect(CustomAcpDriver.decodeConfig(config)).toMatchObject(config);
    expect(() => CustomAcpDriver.decodeConfig({ versionCommand: config.versionCommand })).toThrow(/<your-agent> acp/);
  });

  it.each(["", "   ", 42, null])("rejects an invalid version command: %j", (versionCommand) => {
    expect(() => CustomAcpDriver.decodeConfig({ cli: "fx acp", versionCommand })).toThrow(/config\.versionCommand/);
  });

  it("advertises the custom rail, multi-instance, and the passthrough model", () => {
    expect(CustomAcpDriver.metadata).toMatchObject({
      access: "custom",
      supportsMultipleInstances: true,
    });
    expect(CustomAcpDriver.models).toEqual({
      default: "agent-default",
      options: [{ id: "agent-default", label: "Agent default", custom: true }],
    });
    expect(CustomAcpDriver.install).toBeUndefined();
  });
});

describe("CustomAcpDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (
    environment: Record<string, string> = {},
    config: AcpConfig = { cli: FAKE_CLI, fullAuto: false },
  ) => {
    instance = await CustomAcpDriver.create({
      instanceId: "custom-test",
      displayName: "Custom Test",
      environment,
      enabled: true,
      config,
    });
    recorder = recordEvents(instance.adapter);
  };

  const writeSubcommandCli = () => {
    const fixture = join(scratch, "subcommand-cli.mjs");
    writeFileSync(fixture, `
      switch (JSON.stringify(process.argv.slice(2))) {
        case '["--version"]':
          console.log("0.8.2");
          break;
        case '["acp"]':
          await import(${JSON.stringify(pathToFileURL(FAKE_CLI).href)});
          break;
        default:
          process.exit(1);
      }
    `);
    return `"${process.execPath}" "${fixture}"`;
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-custom-acp-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.XAI_API_KEY;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("replaces the session when the agents server's bearer changes between turns", async () => {
    const launches = join(scratch, "launches.txt");
    const dump = join(scratch, "launch.json");
    await create({ FAKE_ACP_LAUNCH_COUNT_FILE: launches, FAKE_ACP_DUMP: dump });
    const turn = (text: string, token: string) => ({
      threadId: "custom-agents", text, model: "agent-default", approvalMode: "ask" as const,
      integrations: { agents: { command: "node", args: ["agents-proxy"], env: { OMB_COMMS_TOKEN: token } } },
    });
    const mounted = () => (JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Array<{ name: string; env: Array<{ name: string; value: string }> }>)
      .find((server) => server.name === "agents");
    const first = await instance.adapter.sendTurn(turn("hello", "generation-1-token"));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(mounted()?.env).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "generation-1-token" });
    const before = Number(readFileSync(launches, "utf8"));
    const same = await instance.adapter.sendTurn(turn("same configuration", "generation-1-token"));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === same.turnId);
    expect(Number(readFileSync(launches, "utf8"))).toBe(before);
    const second = await instance.adapter.sendTurn(turn("follow up", "generation-2-token"));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(Number(readFileSync(launches, "utf8"))).toBe(before + 1);
    expect(mounted()?.env).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "generation-2-token" });
  });

  it("runs a full turn through an arbitrary ACP CLI with canonical events", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-custom", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed",
      "item.started",
      "item.completed",
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "customAcp")).toBe(true);
    const text = recorder.events.find((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")!;
    expect((text as { text?: string }).text).toBe("hello from fake acp");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("respawns once when a fresh process lists no models and refuses the one asked for (#9907)", async () => {
    const missing = join(scratch, "models-missing"), launches = join(scratch, "launches");
    writeFileSync(missing, "");
    await create({ FAKE_ACP_MODELS: "fixture-a,fixture-b", FAKE_ACP_MODELS_MISSING_ONCE: missing, FAKE_ACP_LAUNCH_COUNT_FILE: launches });
    await instance.adapter.sendTurn({ threadId: "t-cold", text: "hi", model: "fixture-b" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(readFileSync(launches, "utf8").trim()).toBe("2");
  });

  it("names the person's own agent in what it tells them, never \"Custom (ACP)\"", async () => {
    process.env.FAKE_ACP_MODE = "empty-reply";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-custom-name", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: "Custom Test finished without replying." });
  });

  it("passes instance env to the child but strips foreign provider keys", async () => {
    process.env.XAI_API_KEY = "xai-should-not-leak";
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create({ MY_AGENT_TOKEN: "tok-123" });
    await instance.adapter.sendTurn({ threadId: "t-custom-env", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string | undefined> };
    expect(seen.env.MY_AGENT_TOKEN).toBe("tok-123");
    expect(seen.env.XAI_API_KEY).toBeUndefined();
  });

  it("reports available with a working CLI and no sign-in requirement", async () => {
    await create();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available" });
  });

  it("uses a separate version command for an ACP subcommand", async () => {
    const command = writeSubcommandCli();
    await create({}, CustomAcpDriver.decodeConfig({
      cli: `${command} acp`,
      versionCommand: `${command} --version`,
    }));

    expect(await instance.snapshot()).toMatchObject({ state: "available", version: "0.8.2" });
    await instance.adapter.sendTurn({ threadId: "t-custom-subcommand", text: "hi" });
    const completed = await recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ ok: true });
  });

  it("appends --version to the ACP command when the version command is omitted", async () => {
    const cli = `${writeSubcommandCli()} acp`;
    await create({}, CustomAcpDriver.decodeConfig({ cli }));
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it("identifies a failed version command without exposing its arguments", async () => {
    const command = writeSubcommandCli();
    await create({}, CustomAcpDriver.decodeConfig({
      cli: `${command} acp`,
      versionCommand: `${command} private-probe-argument`,
    }));

    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining("config.versionCommand") });
    expect(snapshot.reason).not.toMatch(/private-probe-argument|--version/);
  });
});
