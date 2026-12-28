import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { typedOpenCodeModelId } from "../../../shared/opencode-model-id.ts";
import { registerPathDir, unregisterPathDir } from "../../env-path.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { disableOpenCodeAutomations, disableOpenCodeSubagents } from "./opencode-config.ts";
import { cliBinaryStamp, createOpenCodeDriver, discoverOpenCodeModels, isOpenCodeV2OrNewer, openCodeSubagentsRunInBackground, resetOpenCodeModelCache } from "./opencode-go.ts";
import type { ModelCatalog, ProviderInstance } from "../../contracts.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

/** What turns of OpenCode 2.3.0 and newer get, so the model is neither offered nor allowed OpenCode's own subagents. */
const NO_SUBAGENTS = {
  permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
  policies: [{ action: "tool.use", resource: "subagent:*", effect: "deny" }],
};

function catalog(...ids: string[]): ModelCatalog {
  return { default: ids[0] ?? "", options: ids.map((id) => ({ id, label: id })) };
}

describe("disableOpenCodeAutomations", () => {
  it("sets automations to false when OPENCODE_CONFIG_CONTENT is empty or already JSON", () => {
    const empty: Record<string, string | undefined> = {};
    disableOpenCodeAutomations(empty);
    expect(JSON.parse(empty.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false });

    const existing: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", automations: true, provider: { venice: { models: { mine: {} } } } }),
    };
    disableOpenCodeAutomations(existing);
    expect(JSON.parse(existing.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      automations: false,
      provider: { venice: { models: { mine: {} } } },
    });
  });

  it("handles JSONC comments and trailing commas without altering strings", () => {
    const env: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: `{\n  // local override\n  "theme": "https://example.com/a/*b*/,}",\n  "items": [1, 2,],\n  /* enabled before */\n  "automations": true,\n}`,
    };
    disableOpenCodeAutomations(env);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "https://example.com/a/*b*/,}",
      items: [1, 2],
      automations: false,
    });
  });

  it("leaves unreadable or non-object config alone", () => {
    for (const raw of ["{not-json", "[]", "null", '{"a": 1} /* unclosed', "{,}"]) {
      const env: Record<string, string | undefined> = { OPENCODE_CONFIG_CONTENT: raw };
      disableOpenCodeAutomations(env);
      expect(env.OPENCODE_CONFIG_CONTENT, raw).toBe(raw);
    }
  });
});

describe("disableOpenCodeSubagents", () => {
  it("denies the subagent tool without dropping the person's own permissions and policies", () => {
    const empty: Record<string, string | undefined> = {};
    disableOpenCodeSubagents(empty);
    expect(JSON.parse(empty.OPENCODE_CONFIG_CONTENT!)).toEqual(NO_SUBAGENTS);

    const existing: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: "dark",
        permission: { edit: "ask" },
        permissions: [{ action: "shell", resource: "git push *", effect: "deny" }],
        policies: [{ action: "tool.use", resource: "shell:git push *", effect: "deny" }],
      }),
    };
    disableOpenCodeSubagents(existing);
    expect(JSON.parse(existing.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      permission: { edit: "ask" },
      permissions: [{ action: "shell", resource: "git push *", effect: "deny" }, ...NO_SUBAGENTS.permissions],
      policies: [{ action: "tool.use", resource: "shell:git push *", effect: "deny" }, ...NO_SUBAGENTS.policies],
    });
  });

  it("puts both denies last, after an allow of the person's own, and adds them once", () => {
    const allow = { permissions: { action: "*", resource: "*", effect: "allow" }, policies: { action: "tool.use", resource: "*", effect: "allow" } };
    const env: Record<string, string | undefined> = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        permissions: [...NO_SUBAGENTS.permissions, allow.permissions],
        policies: [...NO_SUBAGENTS.policies, allow.policies],
      }),
    };
    disableOpenCodeSubagents(env);
    const once = env.OPENCODE_CONFIG_CONTENT!;
    expect(JSON.parse(once)).toEqual({
      permissions: [allow.permissions, ...NO_SUBAGENTS.permissions],
      policies: [allow.policies, ...NO_SUBAGENTS.policies],
    });
    disableOpenCodeSubagents(env);
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(once);
  });

  it("leaves unreadable or non-object config alone and composes with disableOpenCodeAutomations", () => {
    for (const raw of ["{not-json", "[]", "null", "{,}"]) {
      const env: Record<string, string | undefined> = { OPENCODE_CONFIG_CONTENT: raw };
      disableOpenCodeSubagents(env);
      expect(env.OPENCODE_CONFIG_CONTENT, raw).toBe(raw);
    }
    const env: Record<string, string | undefined> = {};
    disableOpenCodeAutomations(env);
    disableOpenCodeSubagents(env);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false, ...NO_SUBAGENTS });
  });
});

describe("isOpenCodeV2OrNewer", () => {
  it("matches OpenCode 2+ versions and rejects 1.x or unreadable text", () => {
    for (const version of ["2.0.14", "2.6.0-beta.1", "opencode v2.6.4", "3.0.0"]) {
      expect(isOpenCodeV2OrNewer(version), version).toBe(true);
    }
    for (const version of ["1.4.9", "1.19.4", "fake-acp 1.0.0", "", null, undefined]) {
      expect(isOpenCodeV2OrNewer(version), String(version)).toBe(false);
    }
  });
});

describe("openCodeSubagentsRunInBackground", () => {
  it("starts at 2.3.0", () => {
    for (const version of ["2.3.0", "2.3.0-beta.1", "opencode v2.3.2", "2.10.0", "3.0.0"]) {
      expect(openCodeSubagentsRunInBackground(version), version).toBe(true);
    }
    for (const version of ["1.19.6", "2.0.14", "opencode v2.2.7", "fake-acp 1.0.0", "", null, undefined]) {
      expect(openCodeSubagentsRunInBackground(version), String(version)).toBe(false);
    }
  });
});

describe("OpenCode automations", () => {
  const dirs: string[] = [];
  const running: ProviderInstance[] = [];

  const makeScratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-opencode-auto-"));
    dirs.push(dir);
    return dir;
  };

  async function start(options: {
    id: string;
    scratch: string;
    cli?: string;
    models?: string[];
    env?: Record<string, string>;
    fullAuto?: boolean;
  }) {
    const models = options.models ?? ["opencode/big-pickle"];
    const driver = createOpenCodeDriver(async () => catalog(...models));
    const instance = await driver.create({
      instanceId: options.id,
      displayName: "OpenCode",
      enabled: true,
      config: { cli: options.cli ?? FAKE_CLI, fullAuto: options.fullAuto ?? false, workspace: options.scratch },
      environment: {
        HOME: options.scratch,
        USERPROFILE: options.scratch,
        XDG_CONFIG_HOME: options.scratch,
        XDG_DATA_HOME: options.scratch,
        FAKE_ACP_MODELS: models.join(","),
        ...options.env,
      },
    });
    running.push(instance);
    return instance;
  }

  afterEach(async () => {
    while (running.length) await running.pop()!.dispose();
    resetOpenCodeModelCache();
    while (dirs.length) await removeTempDir(dirs.pop()!);
  });

  it("turns off built-in automations on v2 turns while keeping the person's config, typed models, and shared process", async () => {
    const scratch = makeScratch();
    const w1 = join(scratch, "w1");
    const w2 = join(scratch, "w2");
    mkdirSync(w1);
    mkdirSync(w2);
    const dump = join(scratch, "dump.json");
    const instance = await start({
      id: "opencode-auto-v2",
      scratch,
      models: ["opencode/big-pickle", "venice/listed"],
      env: {
        FAKE_ACP_VERSION: "opencode v2.6.4",
        FAKE_ACP_MODELS: "opencode/big-pickle,venice/custom-model",
        FAKE_ACP_DUMP: dump,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", automations: true }),
      },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const typedModel = typedOpenCodeModelId("venice/custom-model")!;
      const first = await instance.adapter.sendTurn({ threadId: "t-v2", botId: "bot-1", text: "hi", model: typedModel, cwd: w1 });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });
      const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string>; pid: number };
      expect(JSON.parse(dumped.env.OPENCODE_CONFIG_CONTENT!)).toEqual({
        theme: "dark",
        automations: false,
        ...NO_SUBAGENTS,
        provider: { venice: { models: { "custom-model": {} } } },
      });

      const second = await instance.adapter.sendTurn({ threadId: "t-v2-other", botId: "bot-1", text: "again", model: typedModel, cwd: w2 });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });
      const prompts = readFileSync(`${dump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number });
      expect(prompts.map((entry) => entry.pid)).toEqual([dumped.pid, dumped.pid]);
    } finally {
      recorder.stop();
    }
  });

  it("keeps the subagent tool denied under Full access, where OPENCODE_PERMISSION allows everything", async () => {
    const scratch = makeScratch();
    const dump = join(scratch, "full-dump.json");
    const instance = await start({
      id: "opencode-subagent-full",
      scratch,
      fullAuto: true,
      env: { FAKE_ACP_VERSION: "opencode v2.3.0", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const turn = await instance.adapter.sendTurn({ threadId: "t-full", botId: "bot-1", text: "hi", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
      const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(JSON.parse(dumped.env.OPENCODE_PERMISSION!)["*"]).toBe("allow");
      expect(JSON.parse(dumped.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false, ...NO_SUBAGENTS });
    } finally {
      recorder.stop();
    }
  });

  it("keeps OpenCode's own subagents before 2.3.0, where their result comes back in the turn", async () => {
    const scratch = makeScratch();
    const dump = join(scratch, "before-dump.json");
    const instance = await start({
      id: "opencode-subagent-before",
      scratch,
      env: { FAKE_ACP_VERSION: "opencode v2.2.7", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const turn = await instance.adapter.sendTurn({ threadId: "t-before", botId: "bot-1", text: "hi", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
      const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(JSON.parse(dumped.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false });
    } finally {
      recorder.stop();
    }
  });

  it("leaves OPENCODE_CONFIG_CONTENT alone on OpenCode 1.x turns", async () => {
    const scratch = makeScratch();
    const dump = join(scratch, "dump.json");
    const instance = await start({
      id: "opencode-auto-v1",
      scratch,
      env: { FAKE_ACP_VERSION: "opencode 1.19.4", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const turn = await instance.adapter.sendTurn({ threadId: "t-v1", botId: "bot-1", text: "hi", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
      const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(dumped.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    } finally {
      recorder.stop();
    }
  });

  it("turns off built-in automations on v2 one-shot memory runs", async () => {
    const scratch = makeScratch();
    const dump = join(scratch, "oneshot.json");
    const instance = await start({
      id: "opencode-auto-oneshot",
      scratch,
      env: { FAKE_ACP_VERSION: "2.6.4", FAKE_ACP_TEXT_REPLY: "summary", FAKE_ACP_DUMP: dump },
    });
    const reply = await instance.generateMemoryText?.("summarize");
    expect(reply).toBeTruthy();
    const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
    expect(JSON.parse(dumped.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false, ...NO_SUBAGENTS });
  });

  it("turns off built-in automations during v2 model discovery only", async () => {
    const scratch = makeScratch();
    const baseEnv = { ...process.env };
    delete baseEnv.OPENCODE_CONFIG_CONTENT;

    const v2Dump = join(scratch, "probe-v2.json");
    const v2Env: Record<string, string | undefined> = {
      ...baseEnv,
      HOME: scratch,
      USERPROFILE: scratch,
      XDG_CONFIG_HOME: scratch,
      XDG_DATA_HOME: scratch,
      FAKE_ACP_VERSION: "2.6.4",
      FAKE_ACP_MODELS: "opencode/big-pickle",
      FAKE_ACP_MODELS_LIST: "v2",
      FAKE_ACP_DUMP: v2Dump,
    };
    const foundV2 = await discoverOpenCodeModels(v2Env, FAKE_CLI);
    expect(foundV2.options.map((option) => option.id)).toContain("opencode/big-pickle");
    expect(v2Env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(JSON.parse((JSON.parse(readFileSync(v2Dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false });

    const v1Dump = join(scratch, "probe-v1.json");
    const v1Env: Record<string, string | undefined> = {
      ...baseEnv,
      HOME: scratch,
      USERPROFILE: scratch,
      XDG_CONFIG_HOME: scratch,
      XDG_DATA_HOME: scratch,
      FAKE_ACP_VERSION: "opencode 1.19.4",
      FAKE_ACP_MODELS: "opencode/big-pickle",
      FAKE_ACP_MODELS_LIST: "v2",
      FAKE_ACP_DUMP: v1Dump,
    };
    const foundV1 = await discoverOpenCodeModels(v1Env, FAKE_CLI);
    expect(foundV1.options.map((option) => option.id)).toContain("opencode/big-pickle");
    expect((JSON.parse(readFileSync(v1Dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("re-probes when the OpenCode binary changes from 1.x to 2.6+", async () => {
    const scratch = makeScratch();
    const cli = join(scratch, "opencode");
    const dump = join(scratch, "upgrade.json");
    const writeCopy = (version: string, pad = "") => {
      try { unlinkSync(cli); } catch {}
      writeFileSync(cli, `#!/usr/bin/env node\n${pad}process.env.FAKE_ACP_VERSION = ${JSON.stringify(version)};\nimport(${JSON.stringify(FAKE_CLI)});\n`);
      chmodSync(cli, 0o755);
    };
    writeCopy("opencode 1.19.4");

    const instance = await start({
      id: "opencode-auto-upgrade",
      scratch,
      cli,
      env: { FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const first = await instance.adapter.sendTurn({ threadId: "t-up", botId: "bot-1", text: "first", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });
      expect((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();

      writeCopy("opencode v2.6.4", "// upgraded\n");
      const second = await instance.adapter.sendTurn({ threadId: "t-up", botId: "bot-1", text: "second", model: "opencode/big-pickle" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });
      expect(JSON.parse((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false, ...NO_SUBAGENTS });
    } finally {
      recorder.stop();
    }
  });

  it.skipIf(process.platform === "win32")("stamps the executable PATH entry past a non-executable namesake", () => {
    const dir = makeScratch();
    const next = join(dir, "other");
    mkdirSync(next);
    const shadow = join(dir, "opencode"), real = join(next, "opencode");
    writeFileSync(shadow, "not a command", { mode: 0o600 });
    writeFileSync(real, "first", { mode: 0o755 });
    const env = { PATH: [dir, next].join(delimiter) };
    const before = cliBinaryStamp("opencode", env);
    expect(before.strong).toBe(true);
    writeFileSync(shadow, "another ignored file");
    expect(cliBinaryStamp("opencode", env)).toEqual(before);
    writeFileSync(real, "a new version");
    expect(cliBinaryStamp("opencode", env)).not.toEqual(before);
  });

  it("stamps the resolved target script and treats opaque Windows shims as non-strong", () => {
    const scratch = makeScratch();
    const runner = join(scratch, "node.exe");
    const target = join(scratch, "opencode.js");
    const opaqueShim = join(scratch, "opencode.cmd");
    const otherCopy = join(scratch, "other-opencode.exe");
    writeFileSync(runner, "fake-node");
    writeFileSync(target, "console.log('1.19.4');\n");
    writeFileSync(opaqueShim, "@echo off\r\n");
    writeFileSync(otherCopy, "other");

    const env = { PATH: `${scratch}${delimiter}${process.env.PATH ?? ""}` };
    const before = cliBinaryStamp("opencode", env, "win32", () => ({ command: runner, args: [target] }));
    expect(before.strong).toBe(true);

    writeFileSync(target, "console.log('2.6.4'); // upgraded\n");
    const after = cliBinaryStamp("opencode", env, "win32", () => ({ command: runner, args: [target] }));
    expect(after.strong).toBe(true);
    expect(after.key).not.toBe(before.key);

    const opaque = cliBinaryStamp("opencode", env, "win32", () => ({ command: opaqueShim, args: [] }));
    expect(opaque.strong).toBe(false);
  });

  it.runIf(process.platform === "win32")("re-probes on Windows when the spawn-selected OpenCode copy changes behind a different child PATH", async () => {
    const scratch = makeScratch();
    const spawnDir = join(scratch, "spawn-first");
    const childDir = join(scratch, "child-first");
    mkdirSync(spawnDir);
    mkdirSync(childDir);
    const spawnScript = join(spawnDir, "opencode-target.mjs");
    const childScript = join(childDir, "opencode-target.mjs");
    const writeShim = (dir: string, scriptName: string) => {
      writeFileSync(join(dir, "opencode.cmd"), `@echo off\r\nnode "%~dp0\\${scriptName}" %*\r\n`);
    };
    const writeTarget = (file: string, version: string, pad = "") => {
      writeFileSync(file, `${pad}process.env.FAKE_ACP_VERSION = ${JSON.stringify(version)};\nimport(${JSON.stringify(pathToFileURL(FAKE_CLI).href)});\n`);
    };
    writeShim(spawnDir, "opencode-target.mjs");
    writeShim(childDir, "opencode-target.mjs");
    writeTarget(spawnScript, "opencode 1.19.4");
    writeTarget(childScript, "opencode 1.19.4");

    registerPathDir(spawnDir);
    const dump = join(scratch, "win-upgrade.json");
    try {
      const instance = await start({
        id: "opencode-auto-win-upgrade",
        scratch,
        cli: "opencode",
        env: {
          PATH: `${childDir}${delimiter}${spawnDir}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_ACP_DUMP: dump,
        },
      });
      const recorder = recordEvents(instance.adapter);
      try {
        const first = await instance.adapter.sendTurn({ threadId: "t-win-up", botId: "bot-1", text: "first", model: "opencode/big-pickle" });
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: true });
        expect((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();

        writeTarget(spawnScript, "opencode v2.6.4", "// upgraded\n");
        const second = await instance.adapter.sendTurn({ threadId: "t-win-up", botId: "bot-1", text: "second", model: "opencode/big-pickle" });
        expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });
        expect(JSON.parse((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false, ...NO_SUBAGENTS });
      } finally {
        recorder.stop();
      }
    } finally {
      unregisterPathDir(spawnDir);
    }
  });
});
