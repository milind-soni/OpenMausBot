import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { chatgptPlanStillSignedIn, restoreChatGptPlanSignIn } from "./chatgpt-plan-migration.ts";
import { chatgptAccountDirectory, chatgptAccountHome } from "./drivers/codex-account-home.ts";
import { DATA_DIR, instanceConfigs, loadConfig, persistableInstanceConfigs, saveConfig, type AppConfig } from "./config.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { Store } from "./store.ts";

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

// What a provider-settings save wrote before the fix: the built-in ChatGPT plan without its sign-in mode.
const stripped = { driver: "codex" as const, displayName: "ChatGPT plan" };
const plan = { instanceId: "chatgpt", model: "gpt-fixture" }, onCodex = { instanceId: "codex", model: "gpt-fixture" };
const savedFleet = (instances: InstanceConfigMap, extra: Partial<Pick<AppConfig, "defaultModelSelection" | "automaticRecovery">> = {}) => saveConfig({ instances, ...extra }, { replaceInstances: true });
const boot = (store: Store) => {
  const cfg = loadConfig(), lines: string[] = [];
  const result = restoreChatGptPlanSignIn({ cfg, rename: (ids) => store.renameInstances(ids), save: (patch) => saveConfig(patch), log: (line) => lines.push(line) });
  return { cfg, result, lines };
};
const onDisk = () => JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as AppConfig;
const newStore = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));

describe("a ChatGPT plan saved without its sign-in mode", () => {
  it("moves its bots, chats and defaults to the Codex login they ran on, once, and gets its own sign-in back", () => {
    savedFleet({ codex: { driver: "codex" }, chatgpt: stripped }, { defaultModelSelection: plan, automaticRecovery: { enabled: true, backup: plan } });
    const store = newStore();
    const bot = store.createBot({ modelSelection: plan }, { seedMessages: false });
    const other = store.createBot({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }, { seedMessages: false });
    store.setResumeCursor(bot.id, "chatgpt", "codex-thread-1", bot.threadId);

    const { cfg, result, lines } = boot(store);
    expect(result).toEqual({ moved: 1, saved: true });
    expect(lines).toEqual(["chatgpt plan: restored its own sign-in; moved 1 bot(s) to the Codex account they ran on"]);
    expect(store.bot(bot.id)?.modelSelection).toEqual(onCodex);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({ codex: "codex-thread-1" });
    expect(store.bot(other.id)?.modelSelection.instanceId).toBe("claude");
    expect(cfg.defaultModelSelection).toEqual(onCodex);
    expect(cfg.automaticRecovery).toEqual({ enabled: true, backup: onCodex });
    const disk = onDisk();
    expect(disk.instances?.chatgpt).toEqual({ ...stripped, config: { authMode: "chatgpt-plan" } });
    expect(disk.defaultModelSelection).toEqual(onCodex);
    expect(disk.automaticRecovery).toEqual({ enabled: true, backup: onCodex });
    expect(instanceConfigs(loadConfig()).chatgpt?.config).toEqual({ authMode: "chatgpt-plan" });

    // A bot the person puts on the signed-in ChatGPT plan afterwards stays there on every later start.
    const chosen = store.createBot({ modelSelection: plan }, { seedMessages: false });
    expect(boot(store).result).toEqual({ moved: 0, saved: false });
    expect(store.bot(chosen.id)?.modelSelection).toEqual(plan);
    expect(onDisk().defaultModelSelection).toEqual(onCodex);
  });

  it("keeps its bots when the row still holds its own sign-in, by browser or by device code", () => {
    // Synthetic records only: the shape the browser sign-in saves, and the file Codex's device login writes.
    const browser = () => {
      mkdirSync(chatgptAccountDirectory("chatgpt"), { recursive: true });
      writeFileSync(join(chatgptAccountDirectory("chatgpt"), "credentials.json"), JSON.stringify({ clientId: "oaiapp_fixture", subject: "fixture-subject", hostId: "fixture-host",
        tokens: { access: "fixture-access", refresh: "fixture-refresh", id: "fixture-id", scopes: ["chatgpt.tokens.use.direct"], expiresAt: Date.now() + 3_600_000 } }));
    };
    const device = () => {
      mkdirSync(chatgptAccountHome("chatgpt"), { recursive: true });
      writeFileSync(join(chatgptAccountHome("chatgpt"), "auth.json"), "{}");
    };
    for (const signIn of [browser, device]) {
      rmSync(DATA_DIR, { recursive: true, force: true });
      savedFleet({ codex: { driver: "codex" }, chatgpt: stripped }, { defaultModelSelection: plan });
      signIn();
      expect(chatgptPlanStillSignedIn()).toBe(true);
      const store = newStore();
      const bot = store.createBot({ modelSelection: plan }, { seedMessages: false });
      const { cfg, result } = boot(store);
      expect(result).toEqual({ moved: 0, saved: true });
      expect(store.bot(bot.id)?.modelSelection).toEqual(plan);
      expect(cfg.defaultModelSelection).toEqual(plan);
      expect(onDisk().instances?.chatgpt?.config).toEqual({ authMode: "chatgpt-plan" });
    }
  });

  it("counts a signed-out registration or unreadable storage as no sign-in", () => {
    mkdirSync(chatgptAccountDirectory("chatgpt"), { recursive: true });
    writeFileSync(join(chatgptAccountDirectory("chatgpt"), "credentials.json"), JSON.stringify({ clientId: "oaiapp_fixture", subject: "fixture-subject", hostId: "fixture-host" }));
    expect(chatgptPlanStillSignedIn()).toBe(false);
    writeFileSync(join(chatgptAccountDirectory("chatgpt"), "credentials.json"), "not json");
    expect(chatgptPlanStillSignedIn()).toBe(false);
  });

  it("lists a hidden first Codex account again once bots run on it", () => {
    savedFleet({ codex: { driver: "codex", hidden: true }, chatgpt: stripped });
    const store = newStore();
    store.createBot({ modelSelection: plan }, { seedMessages: false });
    expect(boot(store).result.moved).toBe(1);
    expect(onDisk().instances?.codex).toEqual({ driver: "codex", hidden: false });
  });

  it("keeps a hidden first Codex account hidden when nothing moves onto it", () => {
    savedFleet({ codex: { driver: "codex", hidden: true }, chatgpt: stripped });
    expect(boot(newStore()).result).toEqual({ moved: 0, saved: true });
    expect(onDisk().instances?.codex).toEqual({ driver: "codex", hidden: true });
  });

  it("restores the sign-in without moving bots onto a Codex account with another login", () => {
    for (const codex of [{ driver: "codex" as const, environment: { CODEX_HOME: "/elsewhere" } }, { driver: "codex" as const, enabled: false },
      { driver: "codex" as const, config: { endpoint: { url: "https://api.example.test" } } }]) {
      rmSync(DATA_DIR, { recursive: true, force: true });
      savedFleet({ codex, chatgpt: stripped }, { defaultModelSelection: plan });
      const store = newStore();
      const bot = store.createBot({ modelSelection: plan }, { seedMessages: false });
      const { cfg, result } = boot(store);
      expect(result).toEqual({ moved: 0, saved: true });
      expect(store.bot(bot.id)?.modelSelection).toEqual(plan);
      expect(cfg.defaultModelSelection).toEqual(plan);
      expect(onDisk().instances?.chatgpt?.config).toEqual({ authMode: "chatgpt-plan" });
    }
  });

  it("leaves a person's own setup alone: its own Codex home, Company billing or a direct API", () => {
    for (const chatgpt of [{ ...stripped, environment: { CODEX_HOME: "/second-login" } }, { ...stripped, config: { managed: { url: "https://billing.example.test" } } },
      { ...stripped, config: { endpoint: { url: "https://api.example.test" } } }]) {
      rmSync(DATA_DIR, { recursive: true, force: true });
      savedFleet({ codex: { driver: "codex" }, chatgpt });
      const store = newStore();
      const bot = store.createBot({ modelSelection: plan }, { seedMessages: false });
      expect(boot(store).result).toEqual({ moved: 0, saved: false });
      expect(store.bot(bot.id)?.modelSelection).toEqual(plan);
      expect(onDisk().instances?.chatgpt).toEqual(chatgpt);
      expect(instanceConfigs(loadConfig()).chatgpt?.config).not.toHaveProperty("authMode");
    }
  });

  it("does nothing on a fleet that never saved the ChatGPT plan, or saved it with its sign-in mode", () => {
    savedFleet({ codex: { driver: "codex" } });
    expect(boot(newStore()).result).toEqual({ moved: 0, saved: false });
    savedFleet({ codex: { driver: "codex" }, chatgpt: { ...stripped, config: { authMode: "chatgpt-plan" } } });
    expect(boot(newStore()).result).toEqual({ moved: 0, saved: false });
  });
});

describe("saving the provider list", () => {
  it("keeps the built-in ChatGPT plan's sign-in mode, without freezing the Codex CLI path into it", () => {
    const persisted = persistableInstanceConfigs({ instances: { codex: { driver: "codex", config: { cli: "/fixture/codex" } } } });
    expect(persisted.chatgpt).toEqual({ driver: "codex", displayName: "ChatGPT plan", config: { authMode: "chatgpt-plan" } });
    expect(persistableInstanceConfigs({}).chatgpt?.config).toEqual({ authMode: "chatgpt-plan" });
    expect(persistableInstanceConfigs({ instances: { codex: { driver: "codex" }, chatgpt: { ...stripped, environment: { CODEX_HOME: "/second-login" } } } }).chatgpt)
      .toEqual({ ...stripped, environment: { CODEX_HOME: "/second-login" } });
  });
});
