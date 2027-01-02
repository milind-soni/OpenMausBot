// Guided setup stays outside server/index: no server, store, or bot is started
// until the user has saved a connection and explicitly starts the application.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  DATA_DIR, instanceConfigs, loadConfig, parseStoredConfig, saveConfig,
  stripCredentialEnv, stripWorkspaceCredentialEnv, PROVIDER_CREDENTIAL_ENV, type AppConfig,
} from "./config.ts";
import type { InstanceConfig, ModelCatalog, ProviderSnapshot, StandaloneRelease } from "./contracts.ts";
import { acquireDataDirLease } from "./data-dir-lease.ts";
import { registerStandaloneBinDirs, standaloneAssetFor } from "./engine-standalone.ts";
import { augmentedPath, resetPathCache } from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { ProviderRegistry, type InstallResult } from "./harness/registry.ts";
import { OPENCODE_STANDALONE } from "./drivers/acp/opencode-release.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { commandFor } from "./cli-invocation.ts";
import { defaultSetupIo, SetupCancelled, type SetupIo } from "./cli-prompts.ts";
import { API_ENDPOINTS, ApiKeyDoubted, ApiKeyRefused, fetchSetupModels, normalizeApiUrl, verifySetupCompletion } from "./cli-api-setup.ts";

type Inspection = { snapshot: ProviderSnapshot; models: ModelCatalog };
interface SetupDependencies {
  /** `freshModels` also has the program fetch its current model list. */
  inspect(id: string, entry: InstanceConfig, freshModels?: boolean): Promise<Inspection>;
  install(id: string, entry: InstanceConfig): Promise<InstallResult | false>;
  runCli(cli: string, args: string[], environment?: Record<string, string>): Promise<void>;
  models: typeof fetchSetupModels;
  verify: typeof verifySetupCompletion;
}

async function withRegistry<T>(id: string, entry: InstanceConfig, use: (registry: ProviderRegistry) => Promise<T>): Promise<T> {
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
  try {
    await registry.load({ [id]: entry });
    return await use(registry);
  } finally {
    await registry.disposeAll();
  }
}

const inspect: SetupDependencies["inspect"] = (id, entry, freshModels) => withRegistry(id, entry, async (registry) => {
  const provider = registry.get(id);
  if (!provider) throw new Error("This provider configuration could not be loaded. Check it in app Settings.");
  if (freshModels) await registry.refreshModels(id);
  const snapshot = await provider.snapshot();
  return { snapshot, models: provider.models };
});

const install: SetupDependencies["install"] = (id, entry) => withRegistry(id, entry, (registry) => registry.installRuntime(id));

/** Native CLIs own their OAuth flow; no tokens pass through our prompts. */
export async function runSetupCli(cli: string, args: string[], environment: Record<string, string> = {}): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...environment, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env);
  stripCredentialEnv(env, PROVIDER_CREDENTIAL_ENV);
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const command = resolveCli(cli, args);
  // A terminal sends Ctrl+C to both programs. This one outlives the other to say what became of setup.
  let interrupted = false;
  let child: ChildProcess | undefined;
  const interrupt = () => {
    if (interrupted) child?.kill();
    interrupted = true;
  };
  process.on("SIGINT", interrupt);
  try {
    await new Promise<void>((done, reject) => {
      child = spawn(command.command, command.args, { env, stdio: "inherit", windowsHide: true });
      child.once("error", () => reject(new Error(`Could not start ${cli}. Check that it is installed and on PATH.`)));
      child.once("exit", (code, signal) => {
        if (interrupted || signal === "SIGINT" || code === 130) reject(new SetupCancelled());
        else if (code === 0) done();
        else reject(new Error(`${cli} did not finish successfully. Fix the error shown above, then try again.`));
      });
    });
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
  resetPathCache();
}

const dependencies: SetupDependencies = { inspect, install, runCli: runSetupCli, models: fetchSetupModels, verify: verifySetupCompletion };

function assertDataDir(dataDir: string): void {
  if (resolve(dataDir) !== resolve(DATA_DIR)) throw new Error("Setup data directory mismatch. Restart the CLI with --data-dir.");
}

// loadConfig tolerates a broken file at boot; an onboarding write must refuse one rather than replace its contents.
function checkStoredConfig(dataDir: string): void {
  try {
    parseStoredConfig(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Existing config.json could not be read or validated. Setup has not changed it; repair it before continuing.");
  }
}

export async function isSetupComplete(dataDir: string): Promise<boolean> {
  assertDataDir(dataDir);
  checkStoredConfig(dataDir);
  const cfg = loadConfig();
  const saved = cfg.defaultModelSelection;
  const instances = instanceConfigs(cfg);
  return !!(saved && Object.hasOwn(instances, saved.instanceId) && instances[saved.instanceId]?.enabled !== false);
}

export function readCliStartup(dataDir: string): AppConfig["cliStartup"] {
  assertDataDir(dataDir);
  checkStoredConfig(dataDir);
  return loadConfig().cliStartup;
}

export function saveCliStartup(dataDir: string, settings: NonNullable<AppConfig["cliStartup"]>): void {
  assertDataDir(dataDir);
  const lease = acquireDataDirLease(dataDir);
  try {
    checkStoredConfig(dataDir);
    saveConfig({ cliStartup: settings });
  } finally {
    lease.release();
  }
}

function rawObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function chooseModel(io: SetupIo, models: ModelCatalog): Promise<ModelCatalog["options"][number]> {
  if (!models.options.length) throw new Error("This connection returned no models. Check the provider and try again.");
  let query = "";
  for (;;) {
    const matches = models.options.filter((m) => `${m.label} ${m.id}`.toLowerCase().includes(query.toLowerCase()));
    const preferred = matches.find((m) => m.id === models.default);
    const visible = (preferred ? [preferred, ...matches.filter((m) => m !== preferred)] : matches).slice(0, 20);
    const defaultIndex = visible.findIndex((m) => m.id === models.default);
    const selected = await io.choose("Which model?", [
      ...visible.map((m) => m.label.trim() || m.id),
      "Search models…",
    ], defaultIndex < 0 ? undefined : defaultIndex);
    if (selected < visible.length) return visible[selected]!;
    query = (await io.ask("Model name or part of its ID (Enter shows all): ")).trim();
  }
}

interface NativeChoice {
  id: string;
  driver: string;
  label: string;
  cli: string;
  /** Its npm package, or the build the app downloads itself. */
  pkg: string | StandaloneRelease;
  /** One with neither `login` nor `key` needs no account. */
  login?: readonly string[];
  key?: { env: string; url: string };
  note?: string;
}

const NATIVE: readonly NativeChoice[] = [
  { id: "codex", driver: "codex", label: "ChatGPT / Codex — sign in with your account", cli: "codex", pkg: "@openai/codex", login: ["login"] },
  { id: "claude", driver: "claudeAgent", label: "Claude Code — sign in with your account", cli: "claude", pkg: "@anthropic-ai/claude-code", login: ["auth", "login"] },
  {
    id: "kimi", driver: "kimiAgent", label: "Kimi Code — sign in with your Kimi account", cli: "kimi", pkg: "@moonshot-ai/kimi-code",
    login: ["login"], note: "Kimi shows a code and a link; open the link in any browser and approve the sign-in.",
  },
  {
    id: "gemini", driver: "geminiAgent", label: "Gemini CLI — Gemini API key", cli: "gemini", pkg: "@google/gemini-cli",
    key: { env: "GEMINI_API_KEY", url: "https://aistudio.google.com/apikey" },
    // Google stopped serving Gemini CLI to consumer Google sign-ins on 2026-06-18.
    note: "Gemini CLI no longer accepts personal Google sign-ins; use a Gemini API key. For a Google account, use the Antigravity engine in the app.",
  },
  {
    id: "deepseek", driver: "deepseekAgent", label: "DeepSeek Harness — DeepSeek API key", cli: "dsh", pkg: "@deepseek-ai/dsh",
    key: { env: "DEEPSEEK_API_KEY", url: "https://platform.deepseek.com/api_keys" },
  },
  { id: "opencodeGo", driver: "opencodeGo", label: "OpenCode — free models, no account needed", cli: "opencode", pkg: OPENCODE_STANDALONE },
];

const NATIVE_DRIVERS = new Set(NATIVE.map((n) => n.driver));
const KEY_KEPT = `The key is kept as plaintext in this folder's config.json${process.platform === "win32" ? "" : ", which only you can read"}. Never share that file.`;

async function connectNative(
  choice: NativeChoice, id: string, entry: InstanceConfig, io: SetupIo, deps: SetupDependencies,
): Promise<ModelCatalog> {
  const cli = typeof rawObject(entry.config).cli === "string" ? rawObject(entry.config).cli as string : choice.cli;
  const [name] = choice.label.split(" — ");
  const look = () => io.working(`Looking for ${name}…`, () => deps.inspect(id, entry));
  let state = await look();
  if (state.snapshot.state !== "available") {
    if (cli !== choice.cli) throw new Error("Your custom CLI path is unavailable. Fix that path in Settings before running setup again.");
    if (typeof choice.pkg === "string") {
      if (!await io.confirm(`${name} is not on this computer. Install it with npm install -g ${choice.pkg}?`, true)) throw new SetupCancelled();
      await deps.runCli("npm", ["install", "-g", choice.pkg]);
    } else {
      const bytes = standaloneAssetFor(choice.pkg)?.approxBytes;
      const size = bytes ? ` (${Math.round(bytes / 1_000_000)} MB)` : "";
      if (!await io.confirm(`${name} is not on this computer. Download it now${size}?`, true)) throw new SetupCancelled();
      const installed = await io.working(`Downloading ${name}${size}…`, () => deps.install(id, entry));
      if (!installed) throw new Error(`${name} has no download for this computer.`);
      if (installed !== true) entry.config = { ...rawObject(entry.config), cli: installed.useCli };
    }
    state = await look();
    if (state.snapshot.state !== "available") throw new Error(`${name} is still unavailable. Check the installation output and try again.`);
  }
  const needsNoAccount = !choice.login && !choice.key;
  if (needsNoAccount) {
    // OpenCode 2.3.2 first lists the models it shipped with, some of them withdrawn since; the server offers only today's.
    state = await io.working("Reading the list of models…", () => deps.inspect(id, entry, true));
    if (!state.snapshot.authenticated) throw new Error(`${name} is installed, but its models could not be read. Check the internet connection, then try again.`);
  }
  const before = state.snapshot.authenticated;
  if (!before) {
    if (choice.note) io.log(choice.note);
    if (choice.key) {
      io.log(`Its use is billed to your API account. Create a key: ${choice.key.url}`);
      const key = (await io.secret(`${choice.key.env} (hidden): `)).trim();
      if (!key) throw new Error("An API key is required.");
      entry.environment = { ...entry.environment, [choice.key.env]: key };
      io.log(KEY_KEPT);
    } else {
      let args = [...(choice.login ?? [])];
      if (choice.id === "codex") {
        const method = await io.choose("How do you want to sign in?", [
          "In a browser on this computer", "With a code, on another device — for SSH and servers",
        ], process.env.SSH_CONNECTION ? 1 : 0);
        if (method === 1) args = ["login", "--device-auth"];
      }
      if (args.includes("--device-auth")) io.log("Enable device-code login in ChatGPT security settings if your account requests it.");
      io.log("You sign in with your provider, whose limits apply. MausBot never sees your password.");
      await deps.runCli(cli, args, entry.environment);
    }
    state = await look();
    if (state.snapshot.state !== "available" || !state.snapshot.authenticated) {
      throw new Error(`Sign-in was not confirmed. Finish signing in to ${name}, then try again.`);
    }
  }
  const update = state.snapshot.update;
  if (update) io.log(`${update.title}: ${update.command ?? update.message}`);
  io.log(`${needsNoAccount ? `${name} is ready` : before ? "You're signed in already" : "Signed in"}. The model itself is first used when you send a message.`);
  return state.models;
}

export async function runSetup(
  options: { dataDir: string; port: number },
  io: SetupIo = defaultSetupIo(),
  deps: SetupDependencies = dependencies,
): Promise<boolean> {
  assertDataDir(options.dataDir);
  const lease = acquireDataDirLease(options.dataDir);
  /** Something outside MausBot changed, and stays when setup is cancelled. */
  let elsewhere = false;
  const { runCli, install } = deps;
  deps = {
    ...deps,
    runCli: async (...args) => {
      await io.outside(() => runCli(...args));
      elsewhere = true;
    },
    install: async (...args) => {
      const installed = await install(...args);
      elsewhere = true;
      return installed;
    },
  };
  try {
    checkStoredConfig(options.dataDir);
    registerStandaloneBinDirs(options.dataDir, [OPENCODE_STANDALONE]);
    const cfg = loadConfig();
    const runtime = instanceConfigs(cfg);
    const existing = Object.entries(runtime).filter(([id, entry]) =>
      !!cfg.instances?.[id] && (NATIVE_DRIVERS.has(entry.driver) || entry.driver === "openai-compat") && entry.enabled !== false);
    io.open(cfg.defaultModelSelection ? "MausBot setup" : "Welcome to MausBot");
    if (cfg.defaultModelSelection) io.log("Your bots and conversations stay as they are.");
    const existingStart = NATIVE.length + 1;
    const existingDefault = existing.findIndex(([id]) => id === cfg.defaultModelSelection?.instanceId);
    const providerOptions = [
      ...NATIVE.map((n) => n.label),
      "API key — OpenAI, OpenRouter, Groq or compatible (chat only)",
      ...existing.map(([id, entry]) => `Use existing: ${entry.displayName ?? id}${id === cfg.defaultModelSelection?.instanceId ? " — current" : ""}`),
    ];
    let pick: number | undefined;

    let id: string;
    let entry: InstanceConfig;
    let model: ModelCatalog["options"][number];
    for (;;) {
      pick ??= await io.choose("Which AI should your bots use?", providerOptions, existingDefault < 0 ? 0 : existingDefault + existingStart);
      const prior = pick >= existingStart ? existing[pick - existingStart] : undefined;
      const native = pick < NATIVE.length ? NATIVE[pick] : NATIVE.find((n) => n.driver === prior?.[1].driver);
      try {
        if (native) {
          // Reuse native provider settings; an ID the user repurposed keeps its connection.
          id = prior?.[0] ?? native.id;
          if (!prior && runtime[id] && runtime[id]!.driver !== native.driver) id = `${native.id}-${randomUUID().slice(0, 8)}`;
          entry = { ...(cfg.instances?.[id] ?? { driver: native.driver }), enabled: true };
          const models = await connectNative(native, id, entry, io, deps);
          const saved = cfg.defaultModelSelection;
          model = await chooseModel(io, {
            ...models,
            default: saved?.instanceId === id ? saved.model : models.default,
          });
        } else {
          io.log("API use is billed separately from a ChatGPT or Claude subscription. Your bots can chat and use the tools you connect; working on a computer needs one of the other choices.");
          let url: string;
          let key: string;
          let label: string;
          let reuse = false;
          let routingProvider: string | undefined;
          if (prior) {
            const config = rawObject(prior[1].config);
            const decoded = BUILT_IN_DRIVERS.find((d) => d.driverKind === "openai-compat")!.decodeConfig(config);
            url = normalizeApiUrl(decoded.url);
            key = decoded.key ?? prior[1].environment?.[decoded.apiKeyEnv]
              ?? prior[1].environment?.OPENAI_COMPAT_API_KEY
              ?? process.env[decoded.apiKeyEnv] ?? process.env.OPENAI_COMPAT_API_KEY ?? "";
            routingProvider = decoded.provider;
            label = prior[1].displayName ?? prior[0];
            reuse = !!key;
            if (!key) key = (await io.secret(`API key for ${url} (hidden): `)).trim();
          } else {
            const endpoint = await io.choose("Which API service?", [...API_ENDPOINTS.map((e) => e.label), "Other OpenAI-compatible endpoint"]);
            const preset = API_ENDPOINTS[endpoint];
            url = preset ? preset.url : normalizeApiUrl((await io.ask("API base URL (including /v1): ")).trim());
            label = preset?.label ?? new URL(url).hostname;
            if (preset) io.log(`Create a key: ${preset.keyUrl}`);
            key = (await io.secret(`API key for ${url} (hidden): `)).trim();
          }
          if (!key) throw new Error("An API key is required.");
          const untilKeyAccepted = async <T>(check: () => Promise<T>): Promise<T> => {
            for (;;) {
              try { return await check(); }
              catch (error) {
                if (!(error instanceof ApiKeyDoubted)) throw error;
                io.log(error.message, "problem");
                if (reuse) io.log("A new key is saved as a new connection. Bots on this one keep the old key.");
                const retyped = (await io.secret(error instanceof ApiKeyRefused
                  ? "Paste the API key again, or press Enter to skip (hidden): "
                  : "The key may still be right. Press Enter to move on, or paste the key again (hidden): ")).trim();
                if (!retyped) throw error;
                key = retyped;
                reuse = false;
              }
            }
          };
          let models: ModelCatalog["options"];
          try { models = await untilKeyAccepted(() => io.working("Reading the list of models…", () => deps.models(url, key))); }
          catch (error) {
            if (error instanceof SetupCancelled) throw error;
            if (!(error instanceof ApiKeyDoubted)) io.log(error instanceof Error ? error.message : "Could not load this model catalog.", "problem");
            if (!await io.confirm("Type the ID of a chat model instead?", false)) throw error;
            const manual = (await io.ask("Chat model ID: ")).trim();
            if (!manual) throw new Error("A model ID is required.");
            models = [{ id: manual, label: manual }];
          }
          const previousModel = prior ? rawObject(prior[1].config).model : undefined;
          const preferredModel = cfg.defaultModelSelection?.instanceId === prior?.[0]
            ? cfg.defaultModelSelection?.model : previousModel;
          io.log("Pick a chat model. Ones for images, audio or embeddings can't reply here.");
          model = await chooseModel(io, { default: typeof preferredModel === "string" ? preferredModel : "", options: models });
          await untilKeyAccepted(async () => {
            if (!await io.confirm("Send one short test message? Your API provider may charge for this request.", true)) throw new SetupCancelled();
            await io.working("Waiting for the test reply…", () => (routingProvider ? deps.verify(url, key, model.id, routingProvider) : deps.verify(url, key, model.id)));
          });
          io.log("Test reply received.");
          // API additions never change the URL or key behind an existing bot, and a new instance inherits no global overrides.
          id = reuse && prior ? prior[0] : `api-${randomUUID().slice(0, 8)}`;
          entry = reuse && prior
            ? { ...cfg.instances![id]!, config: { ...rawObject(cfg.instances![id]!.config), model: model.id } }
            : { driver: "openai-compat", displayName: label, config: { url, key, model: model.id, provider: routingProvider ?? "" } };
          if (!reuse) io.log(KEY_KEPT);
        }
        break;
      } catch (error) {
        if (error instanceof SetupCancelled) throw error;
        if (!(error instanceof ApiKeyDoubted)) io.log(error instanceof Error ? error.message : "This connection could not be set up.", "problem");
        io.log("Nothing was saved or changed.");
        const recovery = await io.choose("What next?", ["Try again", "Choose another AI or key", "Cancel setup"], 0);
        if (recovery === 2) throw new SetupCancelled();
        if (recovery === 1) pick = undefined;
      }
    }

    const using = `${entry.displayName ?? NATIVE.find((n) => n.driver === entry.driver)?.label.split(" — ")[0] ?? id} with ${model.label.trim() || model.id}`;
    if (!await io.confirm(`Save ${using} for new bots?`, true)) throw new SetupCancelled();
    // An explicit fleet starts from an empty config's defaults, not instanceConfigs(cfg), whose env holds secrets.
    const instances = { ...(cfg.instances && Object.keys(cfg.instances).length ? cfg.instances : instanceConfigs({})), [id]: entry };
    saveConfig({ instances, defaultModelSelection: { instanceId: id, model: model.id } });
    io.log(`Saved. New bots use ${using}.`);
    return true;
  } catch (error) {
    if (!(error instanceof SetupCancelled)) throw error;
    io.close(`Setup cancelled. Nothing in MausBot was changed${elsewhere ? "; what you installed or signed in to stays" : ""}. ${commandFor(options)(loadConfig().defaultModelSelection ? "setup" : undefined)} starts it again.`);
    return false;
  } finally {
    lease.release();
  }
}
