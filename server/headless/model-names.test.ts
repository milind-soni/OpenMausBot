import "../testing/scrub-ambient-omb-env.ts";

import { describe, expect, it } from "vitest";

import { runHeadless } from "./main.ts";
import { closeNames, unlistedModel } from "./model-names.ts";

const instances = [
  { instanceId: "openai", access: "api", snapshot: { state: "available", authenticated: false }, models: { default: "gpt-5", options: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] } },
  { instanceId: "openaiCompat", access: "api", snapshot: { state: "available" }, models: { options: [] } },
];
const models = async (...argv: string[]) => {
  const out: string[] = [];
  const code = await runHeadless(["models", ...argv], { io: { out: (text) => out.push(text), err: (text) => out.push(text), readStdin: async () => "" },
    env: { OPENMAUSBOT_URL: "http://127.0.0.1:19997" }, callTool: (async () => ({ instances })) as any });
  return { code, out: out.join("\n") };
};

describe("models", () => {
  it("prints an engine's model names ready for --model, by its name here or in engine set", async () => {
    expect(await models("openai")).toEqual({ code: 0, out: "openai/gpt-5 · default\nopenai/gpt-5-mini" });
    expect(await models("openai-compatible")).toEqual({ code: 0, out: "This server has no list of models for openaiCompat: use a name from the AI provider, as openaiCompat/MODEL." });
    expect(await models("opnai")).toEqual({ code: 7, out: "error: this server has no engine named opnai\nhint: openmausbot models lists them" });
  });

  it("shows a refused key in the list of engines, which used to say available", async () => {
    expect((await models()).out).toBe("openai · key refused · default gpt-5 · 2 models\nopenaiCompat · available · 0 models");
  });
});

describe("close names", () => {
  it("offers a few names that look like the one typed, and none that do not", () => {
    const names = ["gpt-5", "gpt-5-mini", "gpt-5.6-sol", "claude-sonnet-5-5"];
    expect(closeNames("GPT5", names)[0]).toBe("gpt-5");
    expect(closeNames("claude-sonet-5.5", names)).toEqual(["claude-sonnet-5-5"]);
    expect(closeNames("mistral-large", names)).toEqual([]);
    expect(unlistedModel(instances[0], "gpt-5")).toBeNull();
    expect(unlistedModel(instances[1], "anything")).toBeNull();
  });
});
