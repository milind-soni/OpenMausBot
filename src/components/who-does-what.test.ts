import { beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { ConfigStatus } from "@/state/store";
import { whoDoesWhat, type AiJob, type AiJobRow, type WhoDoesWhatInput } from "./who-does-what";

type Instance = WhoDoesWhatInput["instances"][number];
type BotInput = WhoDoesWhatInput["bots"][number];

const instance = (instanceId: string, driverKind: string, displayName: string, model: string, snapshot: Partial<Instance["snapshot"]> = {}): Instance =>
  ({ instanceId, driverKind, displayName, models: { default: model, options: [] }, snapshot: { state: "available", authenticated: true, ...snapshot } });
const bot = (name: string, instanceId: string, model: string, extra: Partial<BotInput> = {}): BotInput =>
  ({ name, modelSelection: { instanceId, model }, ...extra });
const config = (fields: Partial<ConfigStatus>) => fields as ConfigStatus;

const rowsOf = (input: Partial<WhoDoesWhatInput>) => whoDoesWhat({ config: null, instances: [], bots: [], ...input });
const job = (rows: AiJobRow[], name: AiJob) => rows.find((row) => row.job === name)!;

beforeEach(() => setLocale("en"));

describe("whoDoesWhat", () => {
  it("lists every job once, in a fixed order, and marks each one not set up with no settings", () => {
    const rows = rowsOf({});
    expect(rows.map((row) => row.job)).toEqual(["chat", "routing", "calls", "dictation", "readAloud", "images", "video"]);
    expect(rows.every((row) => row.state === "notSet" && row.provider === null && row.model === null)).toBe(true);
  });

  describe("chat", () => {
    it("names the AI most bots use, and the bots on another one", () => {
      const rows = rowsOf({
        instances: [instance("claude", "claudeAgent", "Claude", "opus"), instance("codex", "codex", "Codex", "gpt-6")],
        bots: [bot("Pepper", "claude", "opus"), bot("Scout", "codex", "gpt-6"), bot("Ada", "claude", "opus"), bot("Lin", "claude", "sonnet")],
      });
      expect(job(rows, "chat")).toEqual({ job: "chat", state: "ready", provider: "Claude", model: "opus", scope: "bot", overrides: ["Scout", "Lin"] });
    });

    it("falls back to the AI a new bot would start on when there are no bots, passing over a signed-out one", () => {
      const rows = rowsOf({
        instances: [instance("codex", "codex", "Codex", "gpt-6"), instance("claude", "claudeAgent", "Claude", "opus", { authenticated: false })],
      });
      expect(job(rows, "chat")).toMatchObject({ state: "ready", provider: "Codex", model: "gpt-6", overrides: [] });
    });

    it("shows the provider's default model when the bot saved none", () => {
      const rows = rowsOf({ instances: [instance("claude", "claudeAgent", "Claude", "opus")], bots: [bot("Pepper", "claude", "")] });
      expect(job(rows, "chat")).toMatchObject({ provider: "Claude", model: null });
    });
  });

  describe("routing", () => {
    it("is off while its switch is off, and names the provider and model", () => {
      const decider = { provider: "openrouter", model: "google/gemini-flash", configured: true, enabled: false, jobs: { roomRouting: true } } as const;
      expect(job(rowsOf({ config: config({ decider }) }), "routing")).toMatchObject({ state: "off", provider: "OpenRouter", model: "google/gemini-flash" });
      expect(job(rowsOf({ config: config({ decider: { ...decider, enabled: true } }) }), "routing").state).toBe("ready");
    });

    it("says the Cloud plan decides when it is included", () => {
      const decider = { provider: "jev", configured: true, included: true, enabled: true, jobs: { roomRouting: true } } as const;
      expect(job(rowsOf({ config: config({ decider }) }), "routing")).toMatchObject({ provider: "Cloud plan", model: null });
    });
  });

  describe("calls", () => {
    const live = { configured: true, voice: "marin", readTypedReplies: false, idleMinutes: 5 };

    it("uses gpt-live-1 for OpenAI, the deployment on Azure, and the saved model on Gemini", () => {
      expect(job(rowsOf({ config: config({ live }) }), "calls")).toMatchObject({ state: "ready", provider: "OpenAI", model: "gpt-live-1" });
      expect(job(rowsOf({ config: config({ live: { ...live, provider: "azure", azureDeployment: "my-live" } }) }), "calls")).toMatchObject({ provider: "Azure OpenAI", model: "my-live" });
      expect(job(rowsOf({ config: config({ live: { ...live, provider: "gemini" } }) }), "calls")).toMatchObject({ provider: "Gemini", model: null });
      expect(job(rowsOf({ config: config({ live: { ...live, provider: "custom", customModel: "" } }) }), "calls")).toMatchObject({ provider: "Custom endpoint", model: "gpt-live-1" });
    });

    it("lists bots that call through another provider", () => {
      const bots = [bot("Pepper", "c", "m", { liveOverride: { provider: "fish" } }), bot("Ada", "c", "m", { liveOverride: { provider: "openai" } })];
      expect(job(rowsOf({ config: config({ live }), bots }), "calls").overrides).toEqual(["Pepper"]);
    });

    it("is not set up without a key", () => {
      expect(job(rowsOf({ config: config({ live: { ...live, configured: false } }) }), "calls").state).toBe("notSet");
    });
  });

  describe("dictation", () => {
    it("is this computer's model, or ElevenLabs when the person chose to be heard through it", () => {
      expect(job(rowsOf({ localVoice: "Whisper Base" }), "dictation")).toMatchObject({ state: "ready", provider: "This computer", model: "Whisper Base", scope: "device" });
      const tts = { configured: true, ready: true, voice: "v", hearWith: "elevenlabs" } as const;
      expect(job(rowsOf({ localVoice: "Whisper Base", config: config({ tts }) }), "dictation")).toMatchObject({ provider: "ElevenLabs", scope: "workspace" });
    });

    it("is not set up when this computer has no model installed", () => {
      expect(job(rowsOf({ localVoice: null }), "dictation")).toMatchObject({ state: "notSet", scope: "device" });
    });
  });

  describe("read aloud", () => {
    it("names the voice provider and its speech model, and the bots with a voice of their own", () => {
      const tts = { configured: true, ready: true, voice: "rachel", provider: "fish", fishModel: "s2.1-pro", model: "ignored" } as const;
      const bots = [bot("Pepper", "c", "m", { voice: "adam" }), bot("Ada", "c", "m", { voice: "rachel" }), bot("Lin", "c", "m")];
      expect(job(rowsOf({ config: config({ tts }), bots }), "readAloud")).toMatchObject({ state: "ready", provider: "Fish Audio", model: "s2.1-pro", overrides: ["Pepper"] });
    });

    it("is not set up while no voice is chosen", () => {
      expect(job(rowsOf({ config: config({ tts: { configured: true, ready: false, voice: "" } }) }), "readAloud").state).toBe("notSet");
    });
  });

  describe("images and video", () => {
    it("names the base provider and model", () => {
      const imageGen = { configured: true, ready: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null } as const;
      const videoGen = { provider: "openrouter", model: "veo-4", ready: true, maxPerTurn: 1, dailyUsd: 5 } as const;
      const rows = rowsOf({ config: config({ imageGen, videoGen }) });
      expect(job(rows, "images")).toMatchObject({ state: "ready", provider: "OpenAI", model: "gpt-image-2" });
      expect(job(rows, "video")).toMatchObject({ state: "ready", provider: "OpenRouter", model: "veo-4" });
    });

    it("names the backup when only it has a key", () => {
      const imageGen = {
        configured: true, ready: true,
        primary: { provider: "openai", model: "gpt-image-2", configured: false },
        fallback: { provider: "gemini", model: "imagen-5", configured: true },
      } as const;
      expect(job(rowsOf({ config: config({ imageGen }) }), "images")).toMatchObject({ provider: "Gemini", model: "imagen-5" });
    });

    it("says Automatic when each request picks its own model, and not set up when not ready", () => {
      const rows = rowsOf({ config: config({
        imageGen: { configured: true, ready: true, auto: true },
        videoGen: { provider: "openrouter", model: "veo-4", ready: false, maxPerTurn: 1, dailyUsd: 5 },
      }) });
      expect(job(rows, "images")).toMatchObject({ state: "auto", provider: null, model: null });
      expect(job(rows, "video").state).toBe("notSet");
    });
  });
});
