import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { isModelVariant, type ModelCatalog, type ModelListProblem, type ModelVariantOption, type ProviderErrorCode } from "../../contracts.ts";
import type { AcpConfig } from "./core.ts";
import { killCliTree, spawnCli } from "../../procs.ts";
import { acpModelOption, acpVariantOption, type AcpOptionVariants } from "./config-options.ts";
import { deleteAcpSessions, deletesAcpSessions } from "./session-delete.ts";
import type { AcpModelVariantRead } from "./targeted-model-variant-discovery.ts";

const REQUEST_TIMEOUT_MS = 8_000;
const DISCOVERY_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_MODELS = 128;
/** The `clientInfo.name` every discovery session is opened with. */
export const DISCOVERY_CLIENT_NAME = "openmausbot-model-discovery";

export interface AcpDiscoveryOptions {
  /** A temporary directory the caller owns until its agent's background services have stopped. */
  cwd?: string;
  /** A model select whose values are canonical JSON pairs of provider and model ids. */
  modelIdFormat?: "provider-tuple";
  /** Classify the full RPC refusal before its private details are discarded. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** A saved id listed first that leaves the native session's model unchanged; it becomes the default. */
  passthrough?: { id: string; label: string };
  /** Mark every option `custom: true`, as a custom-only engine's picker lists only those. */
  custom?: boolean;
  /** Switch to each model to read its own variants. False stops after session/new. */
  variants?: boolean;
  /** Variants advertised directly on each model, available even when model switching is disabled. */
  optionVariants?: AcpOptionVariants;
  /** Post-sanitization normalization for discovered variants (e.g. collapsing singleton "none"). */
  normalizeVariants?(variants: ModelVariantOption[]): ModelVariantOption[];
  /** Above this catalog size, read only the current model's variants and skip per-model switches. */
  variantLimit?: number;
  /** One additional model whose variants are read even when the catalog is above variantLimit. */
  variantModel?: string;
  /** Maximum advertised models accepted before discovery refuses the catalog. */
  maxModels?: number;
  /** The catalog default when the agent offers it; otherwise the session's current model. */
  default?: string;
  /** Sent as `clientCapabilities._meta` in initialize, as a turn session sends it, so both see the same model list. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  /** The keys this engine's own spawn vouches for in the bot box, so a token only it may get reaches discovery too. */
  allowEnv?: readonly string[];
  /** The driver kind whose sign-in the bot box leaves readable; without it an engine that signs in with a file looks signed out. */
  engine?: string;
  /** Some CLIs refuse session/new until authenticate ran with a method they advertised. */
  authMethod?(methods: Array<{ id?: string }>, env: Record<string, string | undefined>): string | null;
  authMeta?(env: Record<string, string | undefined>): Record<string, unknown> | undefined;
  /** The picker label for an advertised model, given session/new's result verbatim. */
  label?(model: { id: string; label: string }, sessionNew: unknown): string;
  /** Close stdin and give the agent this many milliseconds to exit on its own, so it can release what it holds,
   * before it is killed. Without it the agent is killed at once. */
  exitGraceMs?: number;
  /** When session/new lists at most one model, wait up to this many milliseconds for a config_option_update listing
   * more, for an agent that answers before its full catalog has loaded. */
  lateCatalogMs?: number;
  /** Remove what the agent kept of the discovery session, once its process has stopped, when session/delete did not. */
  forgetSession?(session: { sessionId: string; cwd: string; env: Record<string, string | undefined> }): Promise<void>;
  /** Tests shorten the whole read's limit and each request's. */
  timeoutMs?: number;
  requestTimeoutMs?: number;
}

/** The agent answered a discovery request with a JSON-RPC error, so it is reachable. Its own text stays
 * off `message`, which callers may show. */
export class AcpDiscoveryRpcError extends Error {
  readonly code: unknown;
  readonly rpcMessage: string;
  readonly classification?: ProviderErrorCode;
  constructor(code: unknown, rpcMessage: string, classification?: ProviderErrorCode) {
    super("ACP model discovery request was rejected by the agent.");
    this.code = code;
    this.rpcMessage = rpcMessage.slice(0, 500);
    this.classification = classification;
  }
}

/** A discovery request, or the whole read, ran out of time. */
export class AcpDiscoveryTimeoutError extends Error {}

/** `session/new` succeeded without a `model` option or `models.availableModels` (older ACP CLI). */
export class AcpDiscoveryUnsupportedError extends Error {
  constructor() {
    super("The ACP agent did not advertise any models. The previous catalog was kept.");
  }
}

/** Catalogs whose per-model effort reads stopped early: every listed model is there, some without their efforts. */
const cutShort = new WeakSet<ModelCatalog>();

export function discoveryCutShort(catalog: ModelCatalog): boolean {
  return cutShort.has(catalog);
}

/** Why a model list could not be read, in words the picker can say: never the agent's own text. */
export function acpDiscoveryProblem(error: unknown, classify?: (error: unknown) => ProviderErrorCode | undefined): ModelListProblem {
  if (error instanceof AcpDiscoveryTimeoutError) return "timedOut";
  return error instanceof AcpDiscoveryRpcError && (error.classification ?? classify?.({ code: error.code, message: error.rpcMessage })) === "invalid_credentials"
    ? "signedOut" : "failed";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Stops the agent, first letting it exit on its own when asked to. Returns whether it stopped. */
async function stopDiscovery(child: ReturnType<typeof spawnCli> | undefined, graceMs: number | undefined): Promise<boolean> {
  if (!child) return true;
  if (graceMs !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, graceMs).unref())]);
  }
  // A wrapper that exits on EOF must wait for its agent (Copilot CLI 1.0.103's npm-loader does, through spawnSync): once the
  // direct child is gone, taskkill /T cannot find the tree. Windows stops it through taskkill, which needs seconds.
  return killCliTree(child, process.platform === "win32" ? 5_000 : 500);
}

const AGENT_DEFAULT = { id: "agent-default", label: "Agent default" };

/** A discovered model or variant id is an opaque key the picker, the request rebuild and the set_model round-trips
 * treat as trusted; the agent advertising it is untrusted, so traversal, control characters, quotes and shell
 * metacharacters are skipped. Real ids include parameterised forms (`grok-4.7[context=256k,fast=true]`). */
function usableDiscoveredId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 200 && !id.includes("..")
    && /^[A-Za-z0-9][A-Za-z0-9 ._():[\]{}=,@+/:-]*$/.test(id);
}

/** Quotes and brackets are allowed only as the exact delimiters of the pair. Neither component can be a CLI flag. */
export function providerModelTuple(id: unknown): { provider: string; model: string } | undefined {
  if (typeof id !== "string" || id.length > 200 || id.includes("..")) return;
  const pair = /^\["([A-Za-z0-9][\w.-]*)","((?:@cf\/|~)?[A-Za-z0-9][\w.:@+/-]*)"\]$/.exec(id);
  return pair ? { provider: pair[1]!, model: pair[2]! } : undefined;
}

/** Bidirectional controls can reorder or hide picker text, so a label rendered for one model must not carry them. */
const BIDI_CONTROLS = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);

function usableDiscoveredLabel(label: unknown): label is string {
  if (typeof label !== "string" || label.length > 200) return false;
  for (const char of label) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || BIDI_CONTROLS.has(code)) return false;
  }
  return true;
}

export function resolveCustomAcpModels(
  env: Record<string, string | undefined>,
  config: Pick<AcpConfig, "cli">,
  _instanceId?: string,
): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli, [], { passthrough: AGENT_DEFAULT, custom: true });
}

/** Reads one advertised model's variant choices without surveying the rest of the catalog. */
export async function discoverAcpModelVariants(
  env: Record<string, string | undefined>,
  cli: string,
  args: string[],
  model: string,
  discovery: AcpDiscoveryOptions = {},
): Promise<AcpModelVariantRead> {
  const catalog = await discoverAcpModels(env, cli, args, { ...discovery, variants: false, variantModel: model });
  const option = catalog.options.find((candidate) => candidate.id === model);
  if (!option) return null;
  return option.variants === undefined ? { state: "unconfirmed" } : { state: "confirmed", variants: option.variants };
}

/** Reads the models an ACP agent advertises in an empty folder, without a prompt, tool, MCP server or permission. */
export async function discoverAcpModels(
  env: Record<string, string | undefined>,
  cli: string,
  args: string[],
  discovery: AcpDiscoveryOptions = {},
): Promise<ModelCatalog> {
  return runDiscovery(env, cli, args, discovery, (_request, readModels) => readModels(), discovery.engine);
}

type Request = (method: string, params: unknown) => Promise<unknown>;

/** One initialized, bounded ACP process; no session, prompt, tools or filesystem requests. */
export function probeAcpAccount(
  env: Record<string, string | undefined>,
  cli: string,
  engine: string,
  allowEnv: readonly string[] | undefined,
  probe: (request: Request) => Promise<boolean>,
): Promise<boolean> {
  return runDiscovery(env, cli, [], { timeoutMs: 10_000, allowEnv }, probe, engine);
}

async function runDiscovery<T>(
  env: Record<string, string | undefined>,
  cli: string,
  args: string[],
  discovery: AcpDiscoveryOptions,
  run: (request: Request, readModels: () => Promise<ModelCatalog>) => Promise<T>,
  engine?: string,
): Promise<T> {
  const cwd = discovery.cwd ?? await mkdtemp(join(tmpdir(), "omb-acp-models-"));
  let child: ReturnType<typeof spawnCli> | undefined;
  let globalTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let failure: Error | undefined;
  let sequence = 0;
  let updateSequence = 0;
  let sessionId: string | undefined;
  let initialized: unknown;
  let latestUpdate: unknown;
  let lateCatalogOver: number | undefined;
  let lateCatalog: unknown;
  let onUpdate: (() => void) | undefined;
  let outputBytes = 0;
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  let result: T;
  let thrown: unknown;
  const fail = (message: string, timedOut = false) => {
    failure ??= timedOut ? new AcpDiscoveryTimeoutError(message) : new Error(message);
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    pending.clear();
    onUpdate?.();
  };
  const count = (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT_BYTES) fail("ACP model discovery exceeded its output limit.");
    return !failure;
  };
  const send = (message: unknown) => { if (!failure) child?.stdin.write(`${JSON.stringify(message)}\n`); };
  const receive = (line: string) => {
    let parsed: unknown;
    try { parsed = JSON.parse(line) as unknown; } catch { return; }
    const message = record(parsed);
    if (!message) return;
    if (typeof message.method === "string" && message.id !== undefined) {
      // Discovery never grants filesystem, terminal, tool or permission requests.
      send(message.method === "session/request_permission"
        ? { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }
        : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unavailable during model discovery" } });
      return;
    }
    if (message.method === "session/update") {
      const params = record(message.params);
      const update = record(params?.update);
      if (sessionId && params?.sessionId === sessionId && update?.sessionUpdate === "config_option_update") {
        latestUpdate = update;
        if (lateCatalog === undefined && lateCatalogOver !== undefined && (acpModelOption(update)?.options.length ?? 0) > lateCatalogOver) lateCatalog = update;
        updateSequence++;
        onUpdate?.();
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error !== undefined) {
      const error = record(message.error);
      entry.reject(new AcpDiscoveryRpcError(error?.code, typeof error?.message === "string" ? error.message : "", discovery.classifyError?.(error)));
    } else entry.resolve(message.result);
  };
  // The first update after session/new that lists more models than `listed`, or undefined once `ms` pass.
  const largerCatalog = async (listed: number, ms: number): Promise<unknown> => {
    const deadline = Date.now() + ms;
    lateCatalogOver = listed;
    while (!failure) {
      if (lateCatalog !== undefined) return lateCatalog;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        onUpdate = () => { clearTimeout(timer); resolve(); };
      });
      onUpdate = undefined;
    }
  };
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new AcpDiscoveryTimeoutError("ACP model discovery request timed out."));
      }, discovery.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  };
  try {
    const box = engine ? { engine, allowEnv: discovery.allowEnv } : discovery.allowEnv?.length ? { allowEnv: discovery.allowEnv } : undefined;
    child = spawnCli(cli, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], ...(box ? { box } : {}) }, "bot");
    child.stdin.on("error", () => fail("Could not write to the ACP agent."));
    child.on("error", () => fail("Could not start the ACP agent for model discovery."));
    child.on("close", () => fail("ACP agent closed during model discovery."));
    child.stdout.on("data", (chunk: Buffer) => {
      if (!count(chunk)) return;
      buffer += decoder.write(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0 && !failure) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { fail("ACP model discovery exceeded its line limit."); break; }
        receive(line);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) fail("ACP model discovery exceeded its line limit.");
    });
    child.stderr.on("data", (chunk: Buffer) => { count(chunk); });
    globalTimer = setTimeout(() => fail("ACP model discovery timed out.", true), discovery.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
    initialized = await request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: DISCOVERY_CLIENT_NAME, version: "1" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(discovery.clientCapabilitiesMeta ? { _meta: discovery.clientCapabilitiesMeta } : {}),
      },
    });
    result = await run(request, readModels);
  } catch (error) {
    thrown = error;
  } finally {
    if (globalTimer) clearTimeout(globalTimer);
    const deleted = sessionId && deletesAcpSessions(initialized) ? (await deleteAcpSessions(request, [sessionId])).length > 0 : false;
    fail("ACP model discovery finished.");
    let stopped = false;
    try {
      stopped = await stopDiscovery(child, discovery.exitGraceMs);
      if (stopped && sessionId && !deleted) await discovery.forgetSession?.({ sessionId, cwd, env }).catch(() => undefined);
    } finally {
      if (discovery.cwd === undefined) await rm(cwd, { recursive: true, force: true });
    }
    // The discovery's own failure says more than a process that would not stop.
    if (!stopped) thrown ??= new Error("The ACP discovery process could not be stopped.");
  }
  if (thrown !== undefined) throw thrown;
  return result!;

  async function readModels(): Promise<ModelCatalog> {
    const advertised = record(initialized);
    const methods: Array<{ id?: string }> = Array.isArray(advertised?.authMethods) ? advertised.authMethods as Array<{ id?: string }> : [];
    const methodId = discovery.authMethod?.(methods, env);
    if (methodId) {
      const meta = discovery.authMeta?.(env);
      await request("authenticate", { methodId, ...(meta ? { _meta: meta } : {}) });
    }
    const initial = await request("session/new", { cwd, mcpServers: [] });
    const rawSessionId = record(initial)?.sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId) throw new Error("ACP model discovery did not return a session.");
    sessionId = rawSessionId;
    const listed = acpModelOption(initial)?.options.length ?? 0;
    const catalogSource = discovery.lateCatalogMs && listed <= 1
      ? await largerCatalog(listed, discovery.lateCatalogMs) ?? initial
      : initial;
    const modelOption = acpModelOption(catalogSource, "model", discovery.optionVariants);
    if (!modelOption) throw new AcpDiscoveryUnsupportedError();
    if (!modelOption.options.length) throw new Error("The ACP agent did not advertise any models. The previous catalog was kept.");
    if (modelOption.options.length > (discovery.maxModels ?? MAX_MODELS)) throw new Error("The ACP model catalog exceeded the discovery limit.");
    const mark = discovery.custom ? { custom: true } : {};
    const { passthrough } = discovery;
    const tupleIds = discovery.modelIdFormat === "provider-tuple";
    const options: ModelCatalog["options"] = passthrough ? [{ ...passthrough, ...mark }] : [];
    let discovered = 0;
    // From here the list is in hand: running out of time, or an agent that stops answering, ends only the per-model
    // effort reads, and every listed model is kept, the ones not reached without their efforts.
    let stoppedEarly = false;
    for (const model of modelOption.options) {
      if (model.id === passthrough?.id) continue;
      const tuple = tupleIds ? providerModelTuple(model.id) : undefined;
      if (tupleIds ? !tuple : !usableDiscoveredId(model.id)) continue;
      discovered++;
      let confirmed: unknown;
      const switches = model.id === discovery.variantModel
        || (discovery.variants !== false && modelOption.options.length <= (discovery.variantLimit ?? Number.POSITIVE_INFINITY));
      if (model.id === modelOption.currentValue) {
        confirmed = catalogSource;
      } else if (switches && failure) {
        stoppedEarly = true;
      } else if (switches) {
        const previousUpdate = updateSequence;
        try {
          const response = modelOption.configId
            ? await request("session/set_config_option", { sessionId, configId: modelOption.configId, value: model.id })
            : await request("session/set_model", { sessionId, modelId: model.id });
          if (acpModelOption(response)?.currentValue === model.id) confirmed = response;
          else if (updateSequence > previousUpdate && acpModelOption(latestUpdate)?.currentValue === model.id) confirmed = latestUpdate;
        } catch (error) {
          if (failure || error instanceof AcpDiscoveryTimeoutError) stoppedEarly = true;
        }
      }
      const advertised = model.variants ?? acpVariantOption(confirmed)?.options
        ?? (!discovery.optionVariants && Array.isArray(record(confirmed)?.configOptions) ? [] : undefined);
      const sanitized = advertised?.flatMap((variant) => isModelVariant(variant.id) && !Array.from(variant.id).some(char => BIDI_CONTROLS.has(char.codePointAt(0)!))
        ? [{ ...variant, label: usableDiscoveredLabel(variant.label) ? variant.label : variant.id }]
        : []);
      const variants = sanitized && discovery.normalizeVariants ? discovery.normalizeVariants(sanitized) : sanitized;
      const named = discovery.label ? discovery.label(model, initial) : model.label;
      const label = usableDiscoveredLabel(named) ? named : model.id;
      const provider = tuple?.provider ?? (usableDiscoveredLabel(model.provider) ? model.provider : undefined);
      options.push({
        id: model.id, label,
        ...(provider ? { provider } : {}), ...mark,
        // A read that confirmed the model keeps its ladder even when empty: undefined would read as
        // "never looked" and a later refresh would resurrect the ladder an earlier read had replaced.
        ...(variants !== undefined ? { variants } : {}),
      });
    }
    // Only the passthrough default left means every advertised model was unusable: keeping the previous catalog
    // beats replacing it with a picker that has lost its models.
    if (!discovered) throw new Error("The ACP agent did not advertise any usable models. The previous catalog was kept.");
    const preferred = discovery.default && options.some((option) => option.id === discovery.default) ? discovery.default : undefined;
    const validCurrent = tupleIds ? providerModelTuple(modelOption.currentValue) : usableDiscoveredId(modelOption.currentValue);
    const current = validCurrent ? modelOption.currentValue : undefined;
    const catalog = { default: passthrough?.id ?? preferred ?? current ?? options[0].id, options };
    if (stoppedEarly) cutShort.add(catalog);
    return catalog;
  }
}
