import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { DATA_DIR, ensureDirs } from "./config.ts";
import { PrimeAgentDriver } from "./drivers/acp/prime-agent.ts";
import { startupModelCachePath } from "./startup-model-catalog.ts";

it("runs a bot on an exact Prime Agent tuple from its saved catalog", async () => {
  ensureDirs();
  const cli = fileURLToPath(new URL("./testing/fake-prime-agent.ts", import.meta.url));
  const model = '["alternate","PrimeIntellect/INTELLECT-4"]';
  const instance = await PrimeAgentDriver.create({
    instanceId: "prime", displayName: "Prime Agent", enabled: true,
    environment: {
      FAKE_PRIME_LOG: join(DATA_DIR, "prime-discovery.jsonl"),
      PRIME_AGENT_CODING_AGENT_DIR: join(DATA_DIR, "prime-agent-home"),
    },
    config: { cli, fullAuto: true },
  });
  try {
    await instance.refreshModels!();
    expect(instance.models.options.some((entry) => entry.id === model)).toBe(true);
  } finally {
    await instance.dispose();
  }

  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined,
    (config, dir) => {
      const path = join(dir, "providers", "engine-models", "prime.json");
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(startupModelCachePath("prime")!, path);
      config.instances.prime = { driver: "primeAgent", config: { cli },
        environment: { FAKE_PRIME_LOG: join(dir, "prime.jsonl"), PRIME_API_KEY: "fixture-key" } };
    });
  const { url, dataDir, logPath } = fixture.info;
  const evidence: unknown[] = [];
  const control = async (...args: string[]) => {
    const result = await runControlOmb([...args, "--url", url]) as any;
    evidence.push({ args, result });
    return result;
  };
  try {
    expect((await control("doctor")).ok).toBe(true);
    const engine = (await control("models", "prime")).instances[0];
    expect(engine.snapshot.state).toBe("available");
    expect(engine.models.options).toContainEqual(expect.objectContaining({ id: model, custom: true }));
    const bot = (await control("new-bot", "--name", "Prime fixture")).bot;
    const target = ["--bot", bot.id, "--task", bot.activeTaskId ?? bot.threadId];
    await control("set-model", ...target, "--instance", "prime", "--model", model);
    expect((await control("send", ...target, "--text", "Reply with the fixture greeting.")).success).toBe(true);
    expect((await control("wait", ...target, "--timeout", "30")).status).toBe("settled");
    const messages = (await control("messages", ...target, "--limit", "10")).messages;
    expect(messages).toContainEqual(expect.objectContaining({ role: "bot", text: "Prime fixture reply" }));
    const receipts = readFileSync(join(dataDir, "prime.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(receipts).toContainEqual(expect.objectContaining({ method: "session/prompt", model }));
    evidence.push({ receipts });
  } finally {
    const evidencePath = `${logPath}.prime-agent.json`;
    await fixture.close();
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    console.info(JSON.stringify({ logPath, evidencePath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 90_000);
