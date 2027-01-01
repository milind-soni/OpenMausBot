import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("tells a bot whose browser is not installed so, and says nothing of installing one that is switched off", async () => {
  const fixture = await launchVerificationServer();
  const env = { OPENMAUSBOT_URL: fixture.info.url };
  const patch = async (path: string, body: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.ok).toBe(true);
  };
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Browser fixture"], { env }) as { bot: { id: string } };
    const told = async () => {
      await runControlOmb(["send", "--bot", bot.id, "--text", "Find me a hotel in Lisbon"], { env });
      await runControlOmb(["wait", "--bot", bot.id, "--timeout", "30"], { env });
      return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).systemPrompt as string;
    };
    expect(await told()).toContain("Your built-in browser is not installed");

    await patch(`/api/bots/${bot.id}`, { browser: false });
    expect(await told()).not.toContain("not installed");
    await patch(`/api/bots/${bot.id}`, { browser: true });
    await patch("/api/config", { features: { browser: false } });
    expect(await told()).not.toContain("not installed");
  } finally {
    await fixture.close();
  }
}, 90_000);
