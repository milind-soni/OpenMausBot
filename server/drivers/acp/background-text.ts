// One tool-free ACP exchange for memory upkeep: a fresh process and session, no MCP servers, an empty
// folder. It fails closed: any agent request, or any tool call it reports, ends the call.
import type { ModelCatalog, TextGenerationOptions, TextGenerationUsage } from "../../contracts.ts";
import type { BoxSpawnOptions, killCliTree, spawnCli } from "../../procs.ts";
import { decodeInjectId } from "../local-inject.ts";
import { acpModelOption, acpVariantOption } from "./config-options.ts";
import type { AcpSupport } from "./core.ts";
import { promptTokenUsage } from "./prompt-usage.ts";

export const BACKGROUND_TEXT_TIMEOUT_MS = 120_000;
export const BACKGROUND_TEXT_MAX_CHARS = 200_000;
const MAX_STDOUT_BYTES = 4_000_000;

function unavailable(model: string): Error {
  return Object.assign(new Error(`The selected model ${model} is unavailable for this background call`), { code: "model_unavailable" });
}

/** Resolves a one-shot turn model for drivers that accept it outside `selectModel` (for example `-m` and `session/set_model`). */
export function oneShotTurnModel(
  support: Pick<AcpSupport, "oneShotModel" | "selectModel" | "resolveTurnModel">,
  env: Record<string, string | undefined>,
  options: TextGenerationOptions,
  models: ModelCatalog,
): string | undefined {
  const requested = options.model ?? options.fallback?.model;
  if (support.selectModel || !requested) return undefined;
  if (!support.oneShotModel) {
    if (!options.requireModel) return undefined;
    const native = resolveOneShotModel(support, requested, env, models);
    if (!native) throw unavailable(requested);
    return native;
  }
  let resolved: string | undefined;
  try {
    resolved = support.oneShotModel(requested, env, models);
  } catch {
    if (options.requireModel) throw unavailable(requested);
    return undefined;
  }
  if (!resolved && options.requireModel && requested !== models.default) throw unavailable(requested);
  return resolved || undefined;
}

/** Sets a one-shot's env for the bot's own model, not the engine's default (a local model server may hold only the
 * model its chats run on), and returns that model for the session to pick. */
export function applyOneShotEnv(
  support: Pick<AcpSupport, "selectModel" | "resolveTurnModel" | "applyTurnEnv">,
  env: Record<string, string | undefined>,
  options: TextGenerationOptions,
  models: ModelCatalog,
  ctx: { fullAuto: false; cwd: string; threadId: string; mcpServers: []; model?: string },
): AcpOneShotInput["model"] {
  const selection = support.selectModel;
  const requestedModel = selection || ctx.model ? options.model ?? options.fallback?.model : undefined;
  const model = selection
    ? (requestedModel && requestedModel !== selection.agentDefault
      ? resolveOneShotModel(support, requestedModel, env, models)
      : undefined)
    : ctx.model;
  if (options.requireModel && requestedModel && selection && !model && requestedModel !== selection.agentDefault) throw unavailable(requestedModel);
  support.applyTurnEnv?.(env, { ...ctx, noEngineImages: true, ...(model ? { model, requestedModel } : {}) });
  const allowUnlisted = selection?.allowLegacy === "configure" && Boolean(
    model && (
      decodeInjectId(requestedModel)
      || models.options.some((option) => option.id === model || option.id === requestedModel)
    ),
  );
  return model && selection
    ? { configId: selection.configId, id: model, legacy: selection.allowLegacy, setWhenUnlisted: selection.setModelWhenUnlisted, ...(allowUnlisted ? { allowUnlisted: true } : {}) }
    : undefined;
}

/** A model the engine can no longer route (e.g. a deleted Qwen provider entry) leaves the session's default to run, as an
 * unoffered one does. */
function resolveOneShotModel(
  support: Pick<AcpSupport, "resolveTurnModel">,
  requestedModel: string,
  env: Record<string, string | undefined>,
  models: ModelCatalog,
): string | undefined {
  try {
    return support.resolveTurnModel?.(requestedModel, env, models) ?? requestedModel;
  } catch {
    return undefined;
  }
}

export interface AcpOneShotInput {
  displayName: string;
  spawn: typeof spawnCli;
  kill: typeof killCliTree;
  /** Security: while the bot box is on, the engine runs in it, as a bot's turn does, so nothing it loads from a HOME a
   * bot can write runs outside the box. */
  box?: BoxSpawnOptions["box"];
  command: string;
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  prompt: string;
  /** The model usage is booked to when the session names none. */
  defaultModel: string;
  /** Picked through this session config option when the session offers it; otherwise the session's own model runs.
   * `legacy`: a required model may also be picked from ACP's older models list, with session/set_model.
   * `setWhenUnlisted`: with `legacy: true`, call session/set_model even when the session lists no models.
   * `allowUnlisted`: attempt the exact known model via session/set_config_option even if omitted from session options, requiring explicit confirmation. */
  model?: { configId: string; id: string; legacy?: boolean | "configure" | undefined; setWhenUnlisted?: boolean | undefined; allowUnlisted?: boolean | undefined } | undefined;
  /** The model's reasoning level or mode, picked the same way, among those the session offers for that model. */
  variant?: string;
  /** Model applied outside `selectModel` (e.g. via argv or `configure`), used for usage attribution once configured. */
  configuredModel?: string;
  pickAuthMethod: (methods: Array<{ id?: string }>) => string | null;
  authMeta?: Record<string, unknown>;
  authRequired: boolean | "if-requested";
  loginNote: string;
  /** Whether a session/new refusal asks for a sign-in; it then fails with `loginNote`. */
  signInRefused?: (error: unknown) => boolean;
  clientCapabilitiesMeta?: Record<string, unknown>;
  configure?: (ctx: { request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>; sessionId: string; session: any }) => Promise<void>;
  options?: TextGenerationOptions;
  timeoutMs?: number;
}

const REFUSAL = "OpenMausBot background text allows no tools, files, terminals or approvals.";

export function runAcpOneShot(input: AcpOneShotInput): Promise<string> {
  const { signal, onUsage } = input.options ?? {};
  const name = input.displayName;
  if (signal?.aborted) return Promise.reject(new Error(`${name} background call aborted`));
  return new Promise<string>((resolve, reject) => {
    const child = input.spawn(input.command, input.argv, { cwd: input.cwd, env: input.env, stdio: ["pipe", "pipe", "pipe"], botWork: true, ...(input.box ? { box: input.box } : {}) });
    let settled = false;
    let buffer = "";
    let received = 0;
    let output = "";
    let sessionId: string | null = null;
    let model: string | undefined;
    let usage: TextGenerationUsage | undefined;
    /** The latest message that listed the session's options: a model's reasoning levels show once it is picked. */
    let settings: unknown;
    let settingsVersion = 0;
    let observedModel: string | undefined;
    let observedModelVersion = 0;
    const recordSettings = (next: unknown) => {
      settings = next;
      settingsVersion++;
      if (!input.model) return;
      const seen = acpModelOption(next, input.model.configId)?.currentValue;
      if (seen !== undefined) {
        observedModel = seen;
        observedModelVersion = settingsVersion;
      }
    };
    let nextId = 1;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

    const finish = async (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      for (const waiter of pending.values()) waiter.reject(error ?? new Error(`${name} background call closed`));
      pending.clear();
      // Windows keeps the session folder locked until the process exits.
      await input.kill(child).catch(() => undefined);
      if (!error && usage) {
        try {
          onUsage?.(usage);
        } catch {
          error = new Error(`${name} usage callback failed`);
        }
      }
      if (error) reject(error);
      else if (!output.trim()) reject(new Error(`${name} background call returned no text`));
      else resolve(output.trim());
    };
    const abort = () => finish(new Error(`${name} background call aborted`));
    const timer = setTimeout(() => finish(new Error(`${name} background call timed out`)), input.timeoutMs ?? input.options?.timeoutMs ?? BACKGROUND_TEXT_TIMEOUT_MS);
    timer.unref?.();

    const send = (message: unknown) => {
      if (settled) return;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {}
    };
    const request = (method: string, params: unknown): Promise<any> => new Promise((ok, fail) => {
      if (settled) return fail(new Error(`${name} background call closed`));
      const id = nextId++;
      pending.set(id, { resolve: ok, reject: fail });
      send({ jsonrpc: "2.0", id, method, params });
    });

    const onMessage = (msg: any) => {
      if (msg?.id !== undefined && msg.method === undefined) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (Array.isArray(msg.result?.configOptions)) recordSettings(msg.result);
        if (!waiter) return;
        if (msg.error) waiter.reject(Object.assign(new Error(`${name} background ${typeof msg.error?.message === "string" ? msg.error.message.slice(0, 200) : "request failed"}`), { code: msg.error?.code, data: msg.error?.data }));
        else waiter.resolve(msg.result);
        return;
      }
      if (msg?.id !== undefined && typeof msg.method === "string") {
        send(msg.method === "session/request_permission"
          ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: REFUSAL } });
        finish(new Error(`${name} background call asked for ${msg.method}, which it may not use`));
        return;
      }
      if (msg?.method !== "session/update") return;
      if (sessionId !== null && msg.params?.sessionId !== undefined && msg.params.sessionId !== sessionId) return;
      const update = msg.params?.update;
      const kind = update?.sessionUpdate;
      if (kind === "tool_call" || kind === "tool_call_update") {
        finish(new Error(`${name} background call tried to use a tool`));
        return;
      }
      if (kind === "config_option_update") {
        if (Array.isArray(update.configOptions)) recordSettings(update);
        return;
      }
      if (kind === "agent_message_chunk") {
        const text = update?.content?.text;
        if (typeof text !== "string") return;
        output += text;
        if (output.length > BACKGROUND_TEXT_MAX_CHARS) finish(new Error(`${name} background answer exceeded its limit`));
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    child.on("close", (code) => finish(new Error(`${name} background process exited ${code ?? "on a signal"}`)));
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      received += chunk.length;
      if (received > MAX_STDOUT_BYTES) return finish(new Error(`${name} background output exceeded its limit`));
      buffer += chunk;
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          // agents print banners and logs on stdout; only JSON lines count
          continue;
        }
        onMessage(msg);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });

    (async () => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "openmausbot_memory", version: "1" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(input.clientCapabilitiesMeta ? { _meta: input.clientCapabilitiesMeta } : {}),
        },
      });
      const methods: Array<{ id?: string }> = Array.isArray(init?.authMethods) ? init.authMethods : [];
      const methodId = input.pickAuthMethod(methods);
      if (methodId) {
        try {
          await request("authenticate", { methodId, ...(input.authMeta ? { _meta: input.authMeta } : {}) });
        } catch {
          if (input.authRequired) throw new Error(input.loginNote);
        }
      } else if (input.authRequired === true) {
        throw new Error(input.loginNote);
      }
      const session = await request("session/new", { cwd: input.cwd, mcpServers: [] }).catch((error: unknown) => { throw input.signInRefused?.(error) ? new Error(input.loginNote) : error; });
      if (typeof session?.sessionId !== "string") throw new Error(`${name} background session/new returned no sessionId`);
      sessionId = session.sessionId;
      model = typeof session?.models?.currentModelId === "string" ? session.models.currentModelId
        : typeof init?._meta?.modelState?.currentModelId === "string" ? init._meta.modelState.currentModelId : undefined;
      const wanted = input.model;
      const offered = wanted ? acpModelOption(settings ?? session, wanted.configId) ?? acpModelOption(session, wanted.configId) : undefined;
      const listed = Boolean(wanted && offered?.configId && offered.options.some(({ id }) => id === wanted.id));
      const attemptUnlisted = Boolean(wanted?.allowUnlisted && offered?.configId && !listed);
      let expectedModel: string | undefined;
      let modelConfirmed = false;
      let afterModelVersion = observedModelVersion;
      if (wanted && offered?.configId && (listed || attemptUnlisted)) {
        if (offered.currentValue !== wanted.id) {
          const beforeModelVersion = observedModelVersion;
          const reply = await request("session/set_config_option", { sessionId, configId: offered.configId, value: wanted.id });
          // Some engines confirm an advertised switch with an empty reply; an unlisted model must be confirmed explicitly.
          const latest = observedModelVersion !== beforeModelVersion ? observedModel : undefined;
          const now = latest ?? acpModelOption(reply, offered.configId)?.currentValue;
          if (now !== wanted.id && (attemptUnlisted || now !== undefined)) {
            throw new Error(`${name} background call did not switch to ${wanted.id} (still ${now ?? "unknown"})`);
          }
          modelConfirmed = now === wanted.id;
        } else {
          modelConfirmed = true;
        }
        expectedModel = wanted.id;
        afterModelVersion = observedModelVersion;
        model = wanted.id;
      } else if (wanted?.legacy === "configure" && !offered?.configId && input.configure) {
        expectedModel = wanted.id;
        afterModelVersion = observedModelVersion;
        model = wanted.id;
      } else if (wanted && (input.options?.requireModel || (wanted.legacy && wanted.setWhenUnlisted && (!offered || offered.options.length === 0)))) {
        const listed = offered?.options.some(({ id }) => id === wanted.id) === true;
        const unlisted = wanted.legacy === true && wanted.setWhenUnlisted === true && (!offered || offered.options.length === 0);
        if ((offered?.currentValue ?? model) !== wanted.id) {
          if (wanted.legacy !== true || (!listed && !unlisted)) throw unavailable(wanted.id);
          const reply = await request("session/set_model", { sessionId, modelId: wanted.id });
          const now = reply?.models?.currentModelId ?? wanted.id;
          if (now !== wanted.id) throw new Error(`${name} background call did not switch to ${wanted.id} (still ${now})`);
        }
        expectedModel = wanted.id;
        afterModelVersion = observedModelVersion;
        model = wanted.id;
      }
      const assertExpectedModel = () => {
        if (expectedModel && (modelConfirmed || observedModelVersion !== afterModelVersion) && observedModel !== expectedModel) {
          throw new Error(`${name} background call changed model to ${observedModel ?? "unknown"} before the prompt`);
        }
      };
      await input.configure?.({ request: (method, params) => request(method, params), sessionId: session.sessionId, session });
      assertExpectedModel();
      if (!input.model && input.configuredModel) model = input.configuredModel;
      if (input.variant) {
        const variant = acpVariantOption(settings);
        if (variant?.options.some(({ id }) => id === input.variant)) {
          if (variant.currentValue !== input.variant) {
            const beforeVariantVersion = settingsVersion;
            const reply = await request("session/set_config_option", { sessionId, configId: variant.configId, value: input.variant });
            const latest = settingsVersion !== beforeVariantVersion ? acpVariantOption(settings)?.currentValue : undefined;
            const now = latest ?? acpVariantOption(reply)?.currentValue;
            if (now !== undefined && now !== input.variant) throw new Error(`${name} background call did not switch to ${input.variant} (still ${now})`);
          }
        } else if (input.options?.requireModel) {
          throw unavailable(`${model ?? input.defaultModel} (${input.variant})`);
        }
      }
      assertExpectedModel();
      const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: input.prompt }] });
      const reported = result?.usage ?? result?._meta ?? {};
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
      const hasInput = count(reported.inputTokens) !== undefined, hasOutput = count(reported.outputTokens) !== undefined;
      const tokens = hasInput || hasOutput ? promptTokenUsage(result) : null;
      if (tokens) {
        usage = {
          model: model ?? input.defaultModel,
          input: hasInput ? count(tokens.input) ?? count(reported.inputTokens) : undefined,
          output: hasOutput ? tokens.output : undefined,
          ...(hasInput && count(tokens.input) !== undefined && count(tokens.cachedInput) !== undefined ? { cachedInput: tokens.cachedInput } : {}),
        };
      }
      if (result?.stopReason !== "end_turn") throw new Error(`${name} background call stopped: ${String(result?.stopReason ?? "unknown")}`);
      finish();
    })().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
