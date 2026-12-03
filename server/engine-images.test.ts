import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { engineImageTool, signInWithoutPictures, type EngineImageFacts } from "../shared/engine-images.ts";
import { botEngineImageTool, createEngineImages, ENGINE_IMAGE_DROPPED, EngineImageRefused, engineImagesPrompt } from "./engine-images.ts";
import { createImageDailyCap } from "./image-daily-cap.ts";
import { applyOneShotEnv } from "./drivers/acp/background-text.ts";
import { GROK_MEDIA_TOOLS_OFF, GROK_SUPPORT } from "./drivers/acp/grok.ts";
import { CODEX_IMAGE_TOOL_OFF, codexTurnConfigArgs } from "./drivers/codex-guest.ts";
import { chatgptPlanCodexArgs } from "./drivers/codex-plan-token.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "omb-engine-images-")); folders.push(dir); return dir; };

const signedIn = { state: "available" as const, authenticated: true };
const CODEX_LOGIN: EngineImageFacts = { driverKind: "codex", snapshot: { ...signedIn, billing: "subscription", account: { method: "login" } } };
const CHATGPT_PLAN: EngineImageFacts = { driverKind: "codex", snapshot: { ...signedIn, chatgptPlan: true, billing: "subscription" } };
const GROK: EngineImageFacts = { driverKind: "grokAgent", snapshot: { ...signedIn, billing: "subscription" } };
const CLAUDE: EngineImageFacts = { driverKind: "claudeAgent", snapshot: { ...signedIn, billing: "subscription" } };

describe("which sign-ins make pictures with the engine's own tool", () => {
  it("is Codex on its own ChatGPT login, and Grok on grok.com", () => {
    expect(engineImageTool(CODEX_LOGIN)).toEqual({ engine: "codex", tools: ["image_gen.imagegen"] });
    expect(engineImageTool(GROK)).toEqual({ engine: "grok", tools: ["image_gen", "image_edit"] });
  });

  it("is not the in-app ChatGPT plan sign-in, a Codex API key, endpoint or company billing, or an API-key instance", () => {
    expect(engineImageTool(CHATGPT_PLAN)).toBeNull();
    expect(engineImageTool({ driverKind: "codex", snapshot: { ...signedIn, account: { method: "api-key" } } })).toBeNull();
    expect(engineImageTool({ driverKind: "codex", snapshot: { ...signedIn, billing: "metered" } })).toBeNull();
    expect(engineImageTool({ ...CODEX_LOGIN, access: "api" })).toBeNull();
    expect(engineImageTool({ ...GROK, access: "custom" })).toBeNull();
  });

  it("is nothing while signed out or unavailable, and never Claude, Gemini or Antigravity", () => {
    expect(engineImageTool({ driverKind: "codex", snapshot: { state: "available", authenticated: false } })).toBeNull();
    expect(engineImageTool({ driverKind: "grokAgent", snapshot: { state: "unavailable", authenticated: true } })).toBeNull();
    expect(engineImageTool({ driverKind: "grokAgent" })).toBeNull();
    for (const driverKind of ["claudeAgent", "geminiAgent", "antigravityAgent"]) {
      expect(engineImageTool({ driverKind, snapshot: signedIn })).toBeNull();
      expect(signInWithoutPictures({ driverKind, snapshot: signedIn })).toBe(true);
    }
    expect(signInWithoutPictures(CHATGPT_PLAN)).toBe(true);
    expect(signInWithoutPictures(CODEX_LOGIN)).toBe(false);
    expect(signInWithoutPictures({ driverKind: "claudeAgent", access: "api", snapshot: signedIn })).toBe(false);
  });

  it("is left out for a Codex model on another provider, a tool selection without it, and a bot with Images off", () => {
    expect(botEngineImageTool(CODEX_LOGIN, { model: "gpt-5.6-sol" })).toEqual({ engine: "codex", tools: ["image_gen.imagegen"] });
    expect(botEngineImageTool(CODEX_LOGIN, { model: "omlx::qwen3" })).toBeNull();
    expect(botEngineImageTool(GROK, { toolScope: { allow: ["native:read_file", "native:image_gen"] } })).toEqual({ engine: "grok", tools: ["image_gen"] });
    expect(botEngineImageTool(GROK, { toolScope: { allow: ["native:read_file"] } })).toBeNull();
    expect(botEngineImageTool(GROK, { toolsOff: ["images"] })).toBeNull();
  });
});

describe("what the bot is told", () => {
  const codex = engineImageTool(CODEX_LOGIN), grok = engineImageTool(GROK);

  it("no picture provider, ChatGPT on Codex: use image_gen, counted against the plan, never ask for a key", () => {
    const text = engineImagesPrompt({ appTools: false, engine: codex });
    expect(text).toContain("use your own image_gen.imagegen tool");
    expect(text).toContain("counted against the person's ChatGPT plan");
    expect(text).toContain("Never ask the person for an image key.");
    expect(text).not.toContain("Settings");
  });

  it("no picture provider, Grok: use image_gen or image_edit, and attach a video with attach_file", () => {
    const text = engineImagesPrompt({ appTools: false, engine: grok });
    expect(text).toContain("use your own image_gen or image_edit tool");
    expect(text).toContain("only if the person's Grok account has SuperGrok");
    expect(text).toContain("attach_file");
  });

  it("no picture provider, Claude: nothing, as before", () => {
    expect(engineImagesPrompt({ appTools: false, engine: engineImageTool(CLAUDE) })).toBe("");
  });

  it("a picture provider and Codex's own tool: generate_image first, the engine's tool only when asked", () => {
    const text = engineImagesPrompt({ appTools: true, engine: codex });
    expect(text).toContain("use generate_image");
    expect(text).toContain("only when the person asks for it");
    expect(engineImagesPrompt({ appTools: true, engine: null })).toBe("");
  });

  it("builds the part from the engine's status, the provider and the bot's switches", () => {
    const host = (facts: EngineImageFacts, appReady = false) => createEngineImages({
      daily: createImageDailyCap(scratch()), maxPerTurn: () => undefined, personTurn: () => true, appReady: () => appReady, facts: () => facts,
    });
    const codexBot = { instanceId: "codex", driverKind: "codex" };
    expect(host(CODEX_LOGIN).part(codexBot, {}, true).text).toContain("use your own image_gen.imagegen tool");
    expect(host(CODEX_LOGIN, true).part(codexBot, {}, true).text).toContain("use generate_image");
    expect(host(CODEX_LOGIN, true).part(codexBot, {}, false).text).toContain("use your own image_gen.imagegen tool");
    expect(host(CHATGPT_PLAN).part({ instanceId: "chatgpt", driverKind: "codex" }, {}, true)).toEqual({ id: "images", label: "Pictures", text: "" });
    expect(host(CODEX_LOGIN).part(codexBot, { toolsOff: ["images"] }, true).text).toBe("");
  });
});

describe("the limits on pictures an engine makes", () => {
  const setup = (options: { cap?: number; maxPerTurn?: number; person?: boolean } = {}) => {
    const daily = createImageDailyCap(scratch(), { cap: options.cap ?? 50 });
    return { daily, host: createEngineImages({ daily, maxPerTurn: () => options.maxPerTurn, personTurn: () => options.person ?? false, appReady: () => false, facts: () => CODEX_LOGIN }) };
  };

  it("turns the engine's tool off for a turn no person started, a bot with Images off, and a full day", () => {
    const { host, daily } = setup({ cap: 1 });
    expect(host.turn("t", true)).toEqual({});
    expect(host.turn("t", false)).toEqual({ noEngineImages: true });
    expect(host.turn("t", true, ["images"])).toEqual({ noEngineImages: true });
    expect(daily.reserve()).toBe(true); daily.settle(true);
    expect(host.turn("t", true)).toEqual({ noEngineImages: true });
  });

  it("lands a person's picture, counts it toward today's cap, and refuses past the images per reply", () => {
    const { host, daily } = setup({ cap: 2, maxPerTurn: 2 });
    host.turn("t", true);
    expect(() => host.land("t", 0)).not.toThrow();
    expect(() => host.land("t", 2)).toThrow(ENGINE_IMAGE_DROPPED.perReply(2));
    expect(() => host.land("t", 1)).not.toThrow();
    expect(daily.full()).toBe(true);
    expect(() => host.land("t", 0)).toThrow(new EngineImageRefused(ENGINE_IMAGE_DROPPED.daily(2)));
  });

  it("drops a picture from a turn no person started, and asks the harness about a turn it did not dispatch", () => {
    const routine = setup();
    routine.host.turn("t", false);
    expect(() => routine.host.land("t", 0)).toThrow(ENGINE_IMAGE_DROPPED.notPerson);
    expect(() => routine.host.land("unseen", 0)).toThrow(ENGINE_IMAGE_DROPPED.notPerson);
    expect(() => setup({ person: true }).host.land("unseen", 0)).not.toThrow();
    expect(routine.daily.full()).toBe(false);
  });
});

describe("how the engines turn their own tool off", () => {
  it("Codex: a feature switch per turn, and always on the ChatGPT plan sign-in", () => {
    expect(codexTurnConfigArgs({ noEngineImages: true }, {})).toEqual([...CODEX_IMAGE_TOOL_OFF]);
    expect(codexTurnConfigArgs({}, {})).toEqual([]);
    expect(chatgptPlanCodexArgs()).toContain("features.image_generation=false");
    expect(chatgptPlanCodexArgs(true)).toContain("features.image_generation=false");
  });

  it("Grok: its media switches in the turn's environment", () => {
    const env: Record<string, string | undefined> = { GROK_HOME: scratch() };
    GROK_SUPPORT.applyTurnEnv!(env, { fullAuto: false, cwd: "/tmp", threadId: "t", mcpServers: [], noEngineImages: true });
    expect(env).toMatchObject(GROK_MEDIA_TOOLS_OFF);
    const person: Record<string, string | undefined> = { GROK_HOME: scratch() };
    GROK_SUPPORT.applyTurnEnv!(person, { fullAuto: false, cwd: "/tmp", threadId: "t", mcpServers: [] });
    expect(person.GROK_IMAGE_GEN).toBeUndefined();
  });

  it("an engine's background one-shot (titles, memory, suggested replies) always starts with them off", () => {
    const env: Record<string, string | undefined> = { GROK_HOME: scratch() };
    applyOneShotEnv({ applyTurnEnv: GROK_SUPPORT.applyTurnEnv }, env, {}, { default: "", options: [] }, { fullAuto: false, cwd: "/tmp", threadId: "t", mcpServers: [] });
    expect(env).toMatchObject(GROK_MEDIA_TOOLS_OFF);
  });
});
