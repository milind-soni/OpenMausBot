// The Grok Build sessions one bridge process hosts: each ACP session is one `@cursor/sdk` local agent, whose id is the
// session id, so a later process resumes it by that id.
import type { AgentOptions, McpServerConfig, ModelListItem, ModelParameterValue, ModelSelection, Run, RunResult, SDKAgent, SDKImage, SettingSource } from "@cursor/sdk";
import { interactionUpdates, promptUsage, streamMessageUpdates, type AcpUpdate } from "./acp-updates.ts";
import { bundledFastLabel } from "./account.ts";
import { createIsolatedAgentStore, isCorruptCheckpointError, prepareResumeStore, type GrokBuildStore } from "./agent-store.ts";

/** The parts of `@cursor/sdk` the bridge uses; tests hand in a fake with the same shapes. */
export interface GrokBuildSdk {
  Agent: {
    create(options: AgentOptions): Promise<SDKAgent>;
    resume(agentId: string, options?: Partial<AgentOptions>): Promise<SDKAgent>;
  };
  JsonlLocalAgentStore: new (rootDir: string) => NonNullable<NonNullable<AgentOptions["local"]>["store"]>;
  Cursor?: { models?: { list(options?: { apiKey?: string }): Promise<ModelListItem[]> } };
}

/** How a process's agents may act, fixed for the process: OpenMausBot's approval level decides it. */
export interface GrokBuildPolicy {
  /** The SDK's own filesystem sandbox for shell commands (none exists on Windows). */
  sandbox: boolean;
  /** The SDK's classifier reviews each tool call before it runs. */
  autoReview: boolean;
  settingSources: SettingSource[];
}

export interface PromptBlock { type: string; text?: string; data?: string; mimeType?: string }

/** The SDK's built-in tool options for a session: `tools` lists what stays, `disallowedTools` removes named tools. */
export interface GrokBuildToolSelection {
  tools?: string[];
  disallowedTools?: string[];
}

const sameSelection = (left: GrokBuildToolSelection, right: GrokBuildToolSelection) =>
  JSON.stringify([left.tools ?? null, left.disallowedTools ?? null]) === JSON.stringify([right.tools ?? null, right.disallowedTools ?? null]);

export class BridgeError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** What the SDK's error class says, for the driver's account-error words. */
export function sdkErrorKind(error: unknown): "auth" | "rate_limit" | "config" | "not_found" | "network" | "busy" | "corrupt_checkpoint" | "other" {
  if (isCorruptCheckpointError(error)) return "corrupt_checkpoint";
  const name = (error as { name?: unknown } | null)?.name;
  switch (name) {
    case "AuthenticationError": return "auth";
    case "RateLimitError": return "rate_limit";
    case "ConfigurationError": case "IntegrationNotConnectedError": return "config";
    case "AgentNotFoundError": return "not_found";
    case "NetworkError": return "network";
    case "AgentBusyError": return "busy";
    default: return "other";
  }
}

function asBridgeError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return new BridgeError(-32000, message, { grokBuild: sdkErrorKind(error), ...(typeof code === "string" ? { code } : {}) });
}

interface ActiveRun {
  run: Run;
  done: Promise<RunResult>;
}

interface Session {
  agent: SDKAgent;
  cwd: string;
  mcpServers: Record<string, McpServerConfig>;
  selection: GrokBuildToolSelection;
  model: string;
  mode: "agent" | "plan";
  active: ActiveRun | null;
  starting: { cancelled: boolean } | null;
  /** Prompts that wait their turn behind the running one: a steer the run gave back, or a run the SDK queued. */
  line: Promise<unknown>;
}

export type Notify = (sessionId: string, update: AcpUpdate) => void;

const fastParamValue = (params: readonly ModelParameterValue[] | undefined): string | undefined =>
  params?.find((param) => param.id === "fast")?.value;

/** Model selections resolved from the account's catalog: `@cursor/sdk` 1.5.3 bills Composer 2.5 as Fast when a
 * request carries only the model id, so `<id>` maps to explicit `fast=false` and `<id>-fast` to `fast=true`.
 * Single-variant models keep their one required parameter set. Other multi-variant models are left to the server's
 * own default. */
export function catalogModelSelections(models: readonly ModelListItem[]): Map<string, ModelSelection> {
  const selections = new Map<string, ModelSelection>();
  const catalogIds = new Set(models.map((model) => model.id));
  for (const model of models) {
    const fastId = `${model.id}-fast`;
    const canAddFast = !model.id.endsWith("-fast") && !catalogIds.has(fastId) && !selections.has(fastId);
    const variants = model.variants ?? [];
    const standardVariants = variants.filter((variant) => fastParamValue(variant.params) === "false");
    const fastVariants = variants.filter((variant) => fastParamValue(variant.params) === "true");
    const standardOnly = standardVariants.length > 0 && fastVariants.length === 0;
    if (standardOnly) {
      const standard = standardVariants.find((variant) => variant.isDefault) ?? standardVariants[0]!;
      selections.set(model.id, { id: model.id, params: standard.params });
      if (canAddFast && bundledFastLabel(model.id) !== null) {
        selections.set(fastId, { id: model.id, params: [{ id: "fast", value: "true" }] });
      }
      continue;
    }
    if (variants.length === 1) {
      const params = variants[0]!.params;
      if (params?.length) selections.set(model.id, { id: model.id, params });
      continue;
    }
    if (standardVariants.length && fastVariants.length) {
      const standard = standardVariants.find((variant) => variant.isDefault) ?? standardVariants[0]!;
      const otherStandard = standard.params.filter((param) => param.id !== "fast");
      const fast = fastVariants.find((variant) =>
        otherStandard.every((param) => variant.params.some((candidate) => candidate.id === param.id && candidate.value === param.value))
      ) ?? fastVariants.find((variant) => variant.isDefault) ?? fastVariants[0]!;
      selections.set(model.id, { id: model.id, params: standard.params });
      if (canAddFast) {
        selections.set(fastId, { id: model.id, params: fast.params });
      }
    }
  }
  return selections;
}

/** As long as the SDK's own model-catalog check waits for an answer before going ahead with the model unchecked. */
const MODEL_LIST_TIMEOUT_MS = 10_000;

/** The model list read for this key, or null when it fails or doesn't answer in time. */
function readModelSelections(list: Promise<ModelListItem[]>): Promise<Map<string, ModelSelection> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, MODEL_LIST_TIMEOUT_MS, null); });
  return Promise.race([list.then(catalogModelSelections, () => null), late]).finally(() => clearTimeout(timer));
}

const STEERED_REPLY = { stopReason: "end_turn", _meta: { grokBuild: { steered: true } } } as const;

/** ACP's `mcpServers` (name/value pairs) as the SDK's record. */
export function sdkMcpServers(servers: unknown): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  if (!Array.isArray(servers)) return out;
  const pairs = (list: unknown) => Object.fromEntries((Array.isArray(list) ? list : [])
    .filter((entry): entry is { name: string; value: string } => typeof entry?.name === "string" && typeof entry?.value === "string")
    .map((entry) => [entry.name, entry.value]));
  for (const server of servers) {
    if (!server || typeof server.name !== "string" || !server.name) continue;
    if (typeof server.url === "string" && (server.type === "http" || server.type === "sse")) {
      out[server.name] = { type: server.type, url: server.url, headers: pairs(server.headers) };
    } else if (typeof server.command === "string") {
      out[server.name] = { type: "stdio", command: server.command, args: Array.isArray(server.args) ? server.args.filter((arg: unknown): arg is string => typeof arg === "string") : [], env: pairs(server.env) };
    }
  }
  return out;
}

export interface AgentHostOptions {
  sdk: GrokBuildSdk;
  policy: GrokBuildPolicy;
  /** Where the agents' own records live: a folder of this engine's in the engine's HOME. */
  storeDir: string;
  defaultModel: string;
  notify: Notify;
}

export class AgentHost {
  private apiKey: string | null = null;
  private selections: { apiKey: string; read: Promise<Map<string, ModelSelection> | null> } | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly options: AgentHostOptions;

  constructor(options: AgentHostOptions) {
    this.options = options;
  }

  authenticate(apiKey: unknown): void {
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new BridgeError(-32000, "Grok Build is not signed in.", { grokBuild: "auth" });
    this.apiKey = apiKey.trim();
  }

  /** Without the catalog the id would be sent alone, and `@cursor/sdk` 1.5.3 bills a bare Composer 2.5 id as Fast:
   * a model the bundled catalog knows at both speeds still states standard speed explicitly. */
  private static selectionWithoutCatalog(id: string): ModelSelection {
    return bundledFastLabel(id) !== null ? { id, params: [{ id: "fast", value: "false" }] } : { id };
  }

  /** The model as the SDK takes it; a model list that can't be read in time leaves the id alone for this call only. */
  private async modelSelection(id: string): Promise<ModelSelection> {
    const apiKey = this.apiKey;
    const models = this.options.sdk.Cursor?.models;
    if (!apiKey || typeof models?.list !== "function") return AgentHost.selectionWithoutCatalog(id);
    if (this.selections?.apiKey !== apiKey) this.selections = { apiKey, read: readModelSelections(models.list({ apiKey })) };
    const entry = this.selections;
    const selections = await entry.read;
    if (!selections && this.selections === entry) this.selections = null;
    return selections?.get(id) ?? AgentHost.selectionWithoutCatalog(id);
  }

  /** The id the person picks for a model as the SDK reports it: a Fast run of a model offered at both speeds is its
   * `<id>-fast` entry. */
  private async pickedModelId(model: ModelSelection): Promise<string> {
    const fast = `${model.id}-fast`;
    const selections = await this.selections?.read;
    const isFast = model.params?.some((param) => param.id === "fast" && param.value === "true");
    return isFast && selections?.get(fast)?.id === model.id ? fast : model.id;
  }

  private async agentOptions(cwd: string, mcpServers: Record<string, McpServerConfig>, model: string, store: GrokBuildStore, selection: GrokBuildToolSelection): Promise<AgentOptions> {
    if (!this.apiKey) throw new BridgeError(-32000, "Grok Build is not signed in.", { grokBuild: "auth" });
    const { policy } = this.options;
    return {
      apiKey: this.apiKey,
      model: await this.modelSelection(model),
      name: "OpenMausBot",
      mcpServers,
      ...(selection.tools ? { tools: selection.tools } : {}),
      ...(selection.disallowedTools ? { disallowedTools: selection.disallowedTools } : {}),
      local: {
        cwd,
        store,
        autoReview: policy.autoReview,
        sandboxOptions: { enabled: policy.sandbox },
        settingSources: policy.settingSources,
        enableAgentRetries: true,
      },
    };
  }

  async newSession(cwd: unknown, servers: unknown, selection: GrokBuildToolSelection = {}): Promise<string> {
    if (typeof cwd !== "string" || !cwd) throw new BridgeError(-32602, "session/new needs an absolute cwd");
    const mcpServers = sdkMcpServers(servers);
    const model = this.options.defaultModel;
    const store = createIsolatedAgentStore(this.options.sdk, this.options.storeDir);
    let agent: SDKAgent;
    try { agent = await this.options.sdk.Agent.create(await this.agentOptions(cwd, mcpServers, model, store, selection)); } catch (error) { throw asBridgeError(error); }
    this.sessions.set(agent.agentId, { agent, cwd, mcpServers, selection, model, mode: "agent", active: null, starting: null, line: Promise.resolve() });
    return agent.agentId;
  }

  async loadSession(sessionId: unknown, cwd: unknown, servers: unknown, selection: GrokBuildToolSelection = {}): Promise<void> {
    if (typeof sessionId !== "string" || !sessionId) throw new BridgeError(-32602, "session/load needs a sessionId");
    if (typeof cwd !== "string" || !cwd) throw new BridgeError(-32602, "session/load needs an absolute cwd");
    const existing = this.sessions.get(sessionId);
    const mcpServers = sdkMcpServers(servers);
    if (existing && sameSelection(existing.selection, selection)) {
      existing.mcpServers = mcpServers;
      return;
    }
    // Neither option is kept on the agent (Cursor SDK 1.5.3), so a session that ran under another selection resumes as a new agent.
    if (existing) this.discard(sessionId, existing);
    const model = this.options.defaultModel;
    let agent: SDKAgent;
    try {
      const store = await prepareResumeStore(this.options.sdk, this.options.storeDir, sessionId);
      agent = await this.options.sdk.Agent.resume(sessionId, await this.agentOptions(cwd, mcpServers, model, store, selection));
    } catch (error) {
      throw asBridgeError(error);
    }
    const resumedModel = agent.model ? await this.pickedModelId(agent.model) : model;
    this.sessions.set(sessionId, { agent, cwd, mcpServers, selection, model: resumedModel, mode: "agent", active: null, starting: null, line: Promise.resolve() });
  }

  private session(sessionId: unknown): Session {
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) throw new BridgeError(-32602, "Unknown Grok Build session");
    return session;
  }

  setModel(sessionId: unknown, modelId: unknown): void {
    if (typeof modelId !== "string" || !modelId.trim()) throw new BridgeError(-32602, "session/set_model needs a modelId");
    this.session(sessionId).model = modelId.trim();
  }

  setMode(sessionId: unknown, modeId: unknown): void {
    if (modeId !== "agent" && modeId !== "plan") throw new BridgeError(-32602, `Unknown mode ${String(modeId)}`);
    this.session(sessionId).mode = modeId;
  }

  model(sessionId: unknown): string {
    return this.session(sessionId).model;
  }

  async cancel(sessionId: unknown): Promise<void> {
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (session?.starting) session.starting.cancelled = true;
    await session?.active?.run.cancel().catch(() => {});
  }

  /** A prompt while a run is going is a steer: the run takes it, or it waits and runs as the next prompt. */
  async prompt(sessionId: unknown, blocks: unknown): Promise<Record<string, unknown>> {
    const session = this.session(sessionId);
    const message = promptMessage(blocks);
    const active = session.active;
    if (active && !message.images?.length && typeof active.run.steer === "function") {
      let outcome: Awaited<ReturnType<NonNullable<Run["steer"]>>>;
      try { outcome = await active.run.steer(message.text); } catch (error) { throw asBridgeError(error); }
      if (outcome === "complete_delivered") return STEERED_REPLY;
      if (outcome !== "revert_to_followup") {
        const queued = outcome.run;
        if (!queued) return STEERED_REPLY;
        return this.inLine(session, () => this.follow(sessionId as string, session, queued));
      }
    }
    return this.inLine(session, () => this.send(sessionId as string, session, message));
  }

  private inLine<T>(session: Session, task: () => Promise<T>): Promise<T> {
    const next = session.line.then(task, task);
    session.line = next.catch(() => {});
    return next;
  }

  private async send(sessionId: string, session: Session, message: { text: string; images?: SDKImage[] }): Promise<Record<string, unknown>> {
    const starting = { cancelled: false };
    session.starting = starting;
    let model: ModelSelection;
    try { model = await this.modelSelection(session.model); } finally { if (session.starting === starting) session.starting = null; }
    if (this.sessions.get(sessionId) !== session) throw new BridgeError(-32602, "Unknown Grok Build session");
    if (starting.cancelled) return { stopReason: "cancelled" };
    let run: Run;
    try {
      run = await session.agent.send(message, {
        model,
        mode: session.mode,
        mcpServers: session.mcpServers,
        onDelta: ({ update }) => { for (const acp of interactionUpdates(update)) this.options.notify(sessionId, acp); },
      });
    } catch (error) {
      if (isCorruptCheckpointError(error)) this.discard(sessionId, session);
      throw asBridgeError(error);
    }
    return this.finish(sessionId, session, run);
  }

  /** A run the SDK started from a queued message: only its stream reports it. */
  private async follow(sessionId: string, session: Session, run: Run): Promise<Record<string, unknown>> {
    const streamed = (async () => {
      for await (const message of run.stream()) for (const acp of streamMessageUpdates(message)) this.options.notify(sessionId, acp);
    })();
    const reply = await this.finish(sessionId, session, run);
    await streamed.catch(() => {});
    return reply;
  }

  private async finish(sessionId: string, session: Session, run: Run): Promise<Record<string, unknown>> {
    const active: ActiveRun = { run, done: run.wait() };
    session.active = active;
    let result: RunResult;
    try {
      result = await active.done;
    } catch (error) {
      if (isCorruptCheckpointError(error)) this.discard(sessionId, session);
      throw asBridgeError(error);
    } finally {
      if (session.active === active) session.active = null;
    }
    if (result.status === "error") {
      const corrupt = isCorruptCheckpointError(result.error?.message);
      if (corrupt) this.discard(sessionId, session);
      throw new BridgeError(-32000, result.error?.message || "Grok Build stopped with an error.", { grokBuild: corrupt ? "corrupt_checkpoint" : "run_error", ...(result.error?.code ? { code: result.error.code } : {}) });
    }
    const usage = promptUsage(result.usage);
    return { stopReason: result.status === "cancelled" ? "cancelled" : "end_turn", ...(usage ? { usage } : {}) };
  }

  close(sessionId: unknown): void {
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) return;
    this.discard(sessionId as string, session);
  }

  /** Closes `session` and removes its map entry only if it is still the registered session for `sessionId`. */
  private discard(sessionId: string, session: Session): void {
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    void session.active?.run.cancel().catch(() => {});
    try { session.agent.close(); } catch { /* already closed */ }
  }

  async closeAll(): Promise<void> {
    for (const id of this.sessions.keys()) this.close(id);
  }
}

/** An ACP prompt's text and image blocks as one SDK message. */
export function promptMessage(blocks: unknown): { text: string; images?: SDKImage[] } {
  const list = Array.isArray(blocks) ? blocks as PromptBlock[] : [];
  const text = list.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n\n");
  const images = list.flatMap((block): SDKImage[] => block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string"
    ? [{ data: block.data, mimeType: block.mimeType }] : []);
  return { text, ...(images.length ? { images } : {}) };
}
