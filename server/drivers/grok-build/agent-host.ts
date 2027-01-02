// The Grok Build sessions one bridge process hosts: each ACP session is one `@cursor/sdk` local agent, whose id is the
// session id, so a later process resumes it by that id.
import type { AgentOptions, McpServerConfig, ModelListItem, Run, RunResult, SDKAgent, SDKImage, SettingSource } from "@cursor/sdk";
import {
  configureVariant, defaultConfig, matchGrokBuildSelection, parseGrokBuildModelList, preserveGrokBuildVariant,
  resolveGrokBuildSelection, storedModel, type GrokBuildModelSelection, type ParsedGrokBuildModel, type SessionModelConfig,
} from "./model-params.ts";
import { interactionUpdates, promptUsage, streamMessageUpdates, type AcpUpdate } from "./acp-updates.ts";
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

const inheritSubagentTools = (selection: GrokBuildToolSelection): boolean =>
  selection.tools !== undefined || (selection.disallowedTools?.length ?? 0) > 0;

const sameSelection = (left: GrokBuildToolSelection, right: GrokBuildToolSelection) =>
  JSON.stringify([left.tools ?? null, left.disallowedTools ?? null]) === JSON.stringify([right.tools ?? null, right.disallowedTools ?? null]);

function sameStringRecord(left?: Record<string, string>, right?: Record<string, string>): boolean {
  const a = left ?? {};
  const b = right ?? {};
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function sameMcpServerConfig(left: McpServerConfig, right: McpServerConfig): boolean {
  const leftType = left.type ?? "stdio";
  const rightType = right.type ?? "stdio";
  if (leftType !== rightType) return false;
  if ("command" in left && "command" in right) {
    const leftArgs = left.args ?? [];
    const rightArgs = right.args ?? [];
    return left.command === right.command
      && left.cwd === right.cwd
      && left.skills === right.skills
      && leftArgs.length === rightArgs.length
      && leftArgs.every((arg, index) => arg === rightArgs[index])
      && sameStringRecord(left.env, right.env);
  }
  if ("url" in left && "url" in right) {
    return left.url === right.url
      && left.skills === right.skills
      && sameStringRecord(left.headers, right.headers)
      && JSON.stringify(left.auth ?? null) === JSON.stringify(right.auth ?? null);
  }
  return false;
}

function sameMcpServers(left: Record<string, McpServerConfig>, right: Record<string, McpServerConfig>): boolean {
  const names = Object.keys(left);
  if (names.length !== Object.keys(right).length) return false;
  return names.every((name) => Object.hasOwn(right, name) && sameMcpServerConfig(left[name], right[name]));
}

function cancelRun(run: Run): Promise<void> {
  if (typeof run.cancel !== "function") return Promise.resolve();
  try {
    return Promise.resolve(run.cancel()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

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

function asBridgeError(error: unknown, runRequestId?: string): BridgeError {
  if (error instanceof BridgeError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const { code, requestId = runRequestId } = (error ?? {}) as { code?: unknown; requestId?: unknown };
  return new BridgeError(-32000, message, {
    grokBuild: sdkErrorKind(error),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof requestId === "string" ? { requestId } : {}),
  });
}

interface TurnOwner {
  summary?: boolean;
  cancelled: boolean;
}

interface ActiveRun {
  owner: TurnOwner;
  run: Run;
  done: Promise<RunResult>;
  cancelling?: Promise<void>;
}

interface Session {
  agent: SDKAgent;
  cwd: string;
  mcpServers: Record<string, McpServerConfig>;
  selection: GrokBuildToolSelection;
  catalog: Catalog;
  config: SessionModelConfig;
  configLine: Promise<unknown>;
  mode: "agent" | "plan";
  active: ActiveRun | null;
  starting: TurnOwner | null;
  turn: TurnOwner | null;
  lineDepth: number;
  /** Prompts that wait their turn behind the running one: a steer the run gave back, or a run the SDK queued. */
  line: Promise<unknown>;
}

export type Notify = (sessionId: string, update: AcpUpdate) => void;

type Catalog = readonly ParsedGrokBuildModel[];
const EMPTY_CATALOG: Catalog = [];

function buildConfigOptions({ catalog, config, mode }: Session) {
  const model = catalog.find((entry) => entry.id === config.model);
  const models = catalog.map(({ id, label }) => ({ value: id, name: label }));
  if (!model) models.push({ value: config.model, name: config.model });
  const options = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: models },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "agent", name: "Agent" }, { value: "plan", name: "Plan" }] },
  ];
  if (model?.variants && model.variantConfigId) {
    const current = config.variant ? model.variants.find((variant) => variant.id === config.variant) : undefined;
    options.push({
      id: model.variantConfigId, name: model.variantConfigId === "optimize_for" ? "Router mode" : "Thinking",
      category: "thought_level", type: "select", currentValue: current?.id ?? "",
      options: model.variants.map(({ id, label }) => ({ value: id, name: label })),
    });
    for (const { id, name, options: values } of model.parameterOptions ?? []) {
      const currentValue = current?.params.find((param) => param.id === id)?.value ?? config.params[id] ?? "";
      options.push({ id, name, category: id, type: "select", currentValue, options: values });
    }
  }
  return options;
}

function sessionState(session: Session) {
  const configOptions = buildConfigOptions(session);
  const availableModels = configOptions[0].options.map(({ value, name }) => ({ modelId: value, name }));
  return { models: { currentModelId: session.config.model, availableModels }, configOptions };
}

function unknownSession(): BridgeError {
  return new BridgeError(-32602, "Unknown Grok Build session");
}

async function persistedModel(store: GrokBuildStore, agentId: string, check: () => void): Promise<GrokBuildModelSelection | undefined> {
  const doc = await store.agents?.get({ agentId });
  check();
  if (!doc) return;
  // Cursor SDK 1.5.3 persists the selection on LocalAgentRunDocument, keyed by turn number.
  let latest: { turnNumber: number; model: GrokBuildModelSelection } | undefined;
  if (store.runs?.list) {
    let cursor: string | undefined;
    do {
      const page = await store.runs.list({ filter: { agentIds: [agentId], cursor } });
      check();
      for (const run of page.items) {
        const model = storedModel(run.model);
        if (model && (!latest || run.turnNumber > latest.turnNumber)) latest = { turnNumber: run.turnNumber, model };
      }
      cursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined;
    } while (cursor);
  }
  return latest?.model ?? storedModel("model" in doc ? doc.model : undefined);
}

/** As long as the SDK's own model-catalog check waits for an answer before going ahead with the model unchecked. */
const MODEL_LIST_TIMEOUT_MS = 10_000;

/** The model list read for this key, or null when it fails or doesn't answer in time. */
function readModelCatalog(list: Promise<ModelListItem[]>): Promise<Catalog | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, MODEL_LIST_TIMEOUT_MS, null); });
  return Promise.race([list.then(parseGrokBuildModelList, () => null), late]).finally(() => clearTimeout(timer));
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
  private selections: { apiKey: string; read: Promise<Catalog | null> } | null = null;
  private refreshing: { apiKey: string; read: Promise<Catalog | null> } | null = null;
  private readonly loading = new Map<string, symbol>();
  private readonly sessions = new Map<string, Session>();
  private readonly options: AgentHostOptions;

  constructor(options: AgentHostOptions) {
    this.options = options;
  }

  authenticate(apiKey: unknown): void {
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new BridgeError(-32000, "Grok Build is not signed in.", { grokBuild: "auth" });
    this.apiKey = apiKey.trim();
  }

  private async modelCatalog(): Promise<Catalog | null> {
    const apiKey = this.apiKey;
    const models = this.options.sdk.Cursor?.models;
    if (!apiKey || typeof models?.list !== "function") return null;
    if (this.selections?.apiKey !== apiKey) this.selections = { apiKey, read: readModelCatalog(models.list({ apiKey })) };
    const entry = this.selections;
    const catalog = await entry.read;
    if (!catalog && this.selections === entry) this.selections = null;
    return catalog;
  }

  private async refreshModelCatalog(): Promise<Catalog | null> {
    const apiKey = this.apiKey;
    const models = this.options.sdk.Cursor?.models;
    if (!apiKey || typeof models?.list !== "function") return null;
    const entry = this.refreshing?.apiKey === apiKey
      ? this.refreshing
      : (this.refreshing = { apiKey, read: readModelCatalog(models.list({ apiKey })) });
    const catalog = await entry.read;
    if (this.refreshing === entry) this.refreshing = null;
    if (!catalog?.length) return null;
    if (this.apiKey === apiKey) this.selections = entry;
    return catalog;
  }

  private agentOptions(cwd: string, mcpServers: Record<string, McpServerConfig>, model: GrokBuildModelSelection, store: GrokBuildStore, selection: GrokBuildToolSelection): AgentOptions {
    if (!this.apiKey) throw new BridgeError(-32000, "Grok Build is not signed in.", { grokBuild: "auth" });
    const { policy } = this.options;
    return {
      apiKey: this.apiKey,
      model,
      name: "OpenMausBot",
      mcpServers,
      ...(selection.tools !== undefined ? { tools: selection.tools } : {}),
      ...(selection.disallowedTools ? { disallowedTools: selection.disallowedTools } : {}),
      local: {
        cwd,
        store,
        autoReview: policy.autoReview,
        sandboxOptions: { enabled: policy.sandbox },
        settingSources: policy.settingSources,
        enableAgentRetries: true,
        ...(inheritSubagentTools(selection) ? { subagentInherit: {} } : {}),
      },
    };
  }

  async newSession(cwd: unknown, servers: unknown, selection: GrokBuildToolSelection = {}): Promise<string> {
    if (typeof cwd !== "string" || !cwd.trim()) throw new BridgeError(-32602, "session/new needs an absolute cwd");
    const mcpServers = sdkMcpServers(servers);
    const store = createIsolatedAgentStore(this.options.sdk, this.options.storeDir);
    const catalog = await this.modelCatalog() ?? EMPTY_CATALOG;
    const config = defaultConfig(catalog, this.options.defaultModel);
    const model = resolveGrokBuildSelection(catalog, config);
    let agent: SDKAgent;
    try { agent = await this.options.sdk.Agent.create(this.agentOptions(cwd, mcpServers, model, store, selection)); } catch (error) { throw asBridgeError(error); }
    this.sessions.set(agent.agentId, { agent, cwd, mcpServers, selection, catalog, config, mode: "agent", active: null, starting: null, turn: null, lineDepth: 0, line: Promise.resolve(), configLine: Promise.resolve() });
    this.advertiseCompact(agent.agentId);
    return agent.agentId;
  }

  async loadSession(sessionId: unknown, cwd: unknown, servers: unknown, selection: GrokBuildToolSelection = {}): Promise<void> {
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new BridgeError(-32602, "session/load needs a sessionId");
    if (typeof cwd !== "string" || !cwd.trim()) throw new BridgeError(-32602, "session/load needs an absolute cwd");
    const existing = this.sessions.get(sessionId);
    const mcpServers = sdkMcpServers(servers);
    if (existing && sameSelection(existing.selection, selection) && sameMcpServers(existing.mcpServers, mcpServers)) {
      this.advertiseCompact(sessionId);
      return;
    }
    // Tool selection and MCP servers are bound when the agent is created or resumed (Cursor SDK 1.7.0), so changing either resumes as a new agent.
    if (existing) this.discard(sessionId, existing);
    const ticket = Symbol();
    this.loading.set(sessionId, ticket);
    const check = () => {
      if (this.loading.get(sessionId) !== ticket || this.sessions.has(sessionId)) throw unknownSession();
    };
    let agent: SDKAgent | undefined;
    try {
      const store = await prepareResumeStore(this.options.sdk, this.options.storeDir, sessionId);
      check();
      const saved = existing ? resolveGrokBuildSelection(existing.catalog, existing.config) : await persistedModel(store, sessionId, check);
      check();
      const catalog = await this.modelCatalog() ?? existing?.catalog ?? EMPTY_CATALOG;
      check();
      const seed = saved
        ? preserveGrokBuildVariant(catalog, matchGrokBuildSelection(catalog, saved), existing?.config)
        : defaultConfig(catalog, this.options.defaultModel);
      const model = resolveGrokBuildSelection(catalog, seed);
      agent = await this.options.sdk.Agent.resume(sessionId, this.agentOptions(cwd, mcpServers, model, store, selection));
      check();
      const resumed = storedModel(agent.model);
      const matched = resumed
        ? matchGrokBuildSelection(catalog, resumed.id === model.id ? {
            ...resumed,
            ...(!resumed.params && model.params ? { params: model.params } : {}),
            ...(resumed.maxMode === undefined && model.maxMode ? { maxMode: true } : {}),
          } : resumed)
        : seed;
      const config = preserveGrokBuildVariant(catalog, matched, seed);
      this.sessions.set(sessionId, {
        agent, cwd, mcpServers, selection, catalog, config, mode: existing?.mode ?? "agent",
        active: null, starting: null, turn: null, lineDepth: 0, line: Promise.resolve(), configLine: Promise.resolve(),
      });
    } catch (error) {
      agent?.close();
      check();
      throw asBridgeError(error);
    } finally {
      if (this.loading.get(sessionId) === ticket) this.loading.delete(sessionId);
    }
    if (this.sessions.has(sessionId)) this.advertiseCompact(sessionId);
  }

  private advertiseCompact(sessionId: string): void {
    if (typeof this.sessions.get(sessionId)?.agent.summarize !== "function") return;
    this.options.notify(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Summarize the conversation" }] });
  }

  private session(sessionId: unknown): Session {
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) throw unknownSession();
    return session;
  }

  private checkSession(sessionId: unknown, session: Session): void {
    if (typeof sessionId !== "string" || this.sessions.get(sessionId) !== session) throw unknownSession();
  }

  private withConfig<T>(sessionId: unknown, session: Session, apply: (catalog: Catalog, config: SessionModelConfig) => T | Promise<T>): Promise<T> {
    const next = session.configLine.then(async () => {
      this.checkSession(sessionId, session);
      const catalog = await this.modelCatalog() ?? session.catalog;
      this.checkSession(sessionId, session);
      const config = catalog === session.catalog ? session.config
        : preserveGrokBuildVariant(catalog, matchGrokBuildSelection(catalog, resolveGrokBuildSelection(session.catalog, session.config)), session.config);
      return apply(catalog, config);
    });
    session.configLine = next.catch(() => {});
    return next;
  }

  async setConfigOption(sessionId: unknown, configId: unknown, value: unknown) {
    const session = this.session(sessionId);
    if (typeof configId !== "string" || !configId.trim() || typeof value !== "string" || !value.trim()) {
      throw new BridgeError(-32602, "Expected a configId and a value");
    }
    return this.withConfig(sessionId, session, async (catalog, config) => {
      let mode = session.mode;
      if (configId === "mode") {
        if (value !== "agent" && value !== "plan") throw new BridgeError(-32602, "Unknown mode");
        mode = value;
      } else if (configId === "model") {
        if (config.model !== value) {
          if (catalog.length && !catalog.some((model) => model.id === value)) {
            const fresh = await this.refreshModelCatalog();
            this.checkSession(sessionId, session);
            if (fresh) catalog = fresh;
            if (catalog.length && !catalog.some((model) => model.id === value)) throw new BridgeError(-32602, "Unknown model");
          }
          config = defaultConfig(catalog, value);
        }
      } else {
        const model = catalog.find((entry) => entry.id === config.model);
        const variant = model && configureVariant(model, config, configId, value);
        if (!variant) throw new BridgeError(-32602, "Unsupported model option or value");
        config = variant;
      }
      session.catalog = catalog;
      session.config = config;
      session.mode = mode;
      return sessionState(session);
    });
  }

  setModel(sessionId: unknown, modelId: unknown) {
    return this.setConfigOption(sessionId, "model", typeof modelId === "string" ? modelId.trim() : modelId);
  }

  setMode(sessionId: unknown, modeId: unknown) {
    return this.setConfigOption(sessionId, "mode", modeId);
  }

  model(sessionId: unknown): string {
    return this.session(sessionId).config.model;
  }

  state(sessionId: unknown) {
    return sessionState(this.session(sessionId));
  }

  async cancel(sessionId: unknown): Promise<void> {
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) return;
    if (session.starting) session.starting.cancelled = true;
    const active = session.active;
    if (active) {
      active.owner.cancelled = true;
      active.cancelling ??= cancelRun(active.run);
      await active.cancelling;
    }
  }

  async summarize(sessionId: unknown): Promise<Record<string, unknown>> {
    if (typeof sessionId !== "string") throw unknownSession();
    const session = this.session(sessionId);
    if (session.active || session.starting || session.lineDepth) throw new BridgeError(-32000, "Grok Build is busy.", { grokBuild: "busy" });
    if (typeof session.agent.summarize !== "function") throw new BridgeError(-32601, "Grok Build cannot summarize this session");
    return this.inLine(session, async () => {
      const owner: TurnOwner = { cancelled: false, summary: true };
      session.starting = owner;
      let run: Run;
      try {
        run = await session.agent.summarize();
      } catch (error) {
        if (owner.cancelled) return { stopReason: "cancelled" };
        throw asBridgeError(error);
      } finally {
        if (session.starting === owner) session.starting = null;
      }
      return this.follow(sessionId, session, run, owner, true);
    });
  }

  /** A prompt while a run is going is a steer: the run takes it, or it waits and runs as the next prompt. */
  async prompt(sessionId: unknown, blocks: unknown): Promise<Record<string, unknown>> {
    if (typeof sessionId !== "string") throw unknownSession();
    const session = this.session(sessionId);
    const message = promptMessage(blocks);
    if (message.text.trim() === "/compact" && !message.images?.length) return this.summarize(sessionId);
    const active = session.active;
    if (active && !active.owner.summary && !active.owner.cancelled && !message.images?.length && typeof active.run.steer === "function") {
      let outcome: Awaited<ReturnType<NonNullable<Run["steer"]>>>;
      try {
        outcome = await active.run.steer(message.text);
      } catch (error) {
        this.checkSession(sessionId, session);
        if (active.owner.cancelled) return { stopReason: "cancelled" };
        throw asBridgeError(error, active.run.requestId);
      }
      if (this.sessions.get(sessionId) !== session) {
        if (typeof outcome === "object" && outcome !== null && outcome.run) void cancelRun(outcome.run);
        throw unknownSession();
      }
      if (active.owner.cancelled) {
        if (typeof outcome === "object" && outcome !== null && outcome.run) {
          await cancelRun(outcome.run);
          this.checkSession(sessionId, session);
        }
        return { stopReason: "cancelled" };
      }
      if (outcome === "complete_delivered") return STEERED_REPLY;
      if (outcome !== "revert_to_followup") {
        const queued = outcome.run;
        if (!queued) return STEERED_REPLY;
        return this.inLine(session, () => this.follow(sessionId, session, queued, active.owner));
      }
    }
    return this.inLine(session, () => this.send(sessionId, session, message));
  }

  private inLine<T>(session: Session, task: () => Promise<T>): Promise<T> {
    const idle = session.lineDepth === 0;
    session.lineDepth += 1;
    const runTask = () => {
      try {
        return task();
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const next = (idle ? runTask() : session.line.then(runTask, runTask)).finally(() => {
      session.lineDepth -= 1;
    });
    session.line = next.catch(() => {});
    return next;
  }

  private async send(sessionId: string, session: Session, message: { text: string; images?: SDKImage[] }): Promise<Record<string, unknown>> {
    this.checkSession(sessionId, session);
    const starting: TurnOwner = { cancelled: false };
    session.starting = starting;
    const ownsTurn = () =>
      this.sessions.get(sessionId) === session
      && !starting.cancelled
      && (session.starting === starting || session.active?.owner === starting);
    try {
      const snapshot = await this.withConfig(sessionId, session, (catalog, config) => {
        session.catalog = catalog;
        session.config = config;
        return { model: resolveGrokBuildSelection(catalog, config), mode: session.mode };
      });
      this.checkSession(sessionId, session);
      if (starting.cancelled) return { stopReason: "cancelled" };
      let run: Run;
      try {
        run = await session.agent.send(message, {
          ...snapshot,
          mcpServers: session.mcpServers,
          local: {
            onConnectionStateChange: (state) => {
              if (ownsTurn() && state.state === "reconnecting") this.options.notify(sessionId, {
                sessionUpdate: "session_info_update", _meta: { grokBuild: { reconnecting: state.attempt } },
              });
            },
          },
          onDelta: ({ update }) => {
            if (ownsTurn()) for (const acp of interactionUpdates(update)) this.options.notify(sessionId, acp);
          },
        });
      } catch (error) {
        if (isCorruptCheckpointError(error)) {
          this.discard(sessionId, session);
          throw asBridgeError(error);
        }
        this.checkSession(sessionId, session);
        if (starting.cancelled) return { stopReason: "cancelled" };
        throw asBridgeError(error);
      }
      if (this.sessions.get(sessionId) !== session) {
        void cancelRun(run);
        throw unknownSession();
      }
      if (starting.cancelled) {
        if (session.starting === starting) session.starting = null;
        await cancelRun(run);
        this.checkSession(sessionId, session);
        return { stopReason: "cancelled" };
      }
      const streamed = (async () => {
        for await (const event of run.stream()) {
          if (starting.cancelled || this.sessions.get(sessionId) !== session) break;
          if (event.type === "summary") for (const update of streamMessageUpdates(event)) this.options.notify(sessionId, update);
        }
      })().catch(() => {});
      const reply = await this.finish(sessionId, session, run, starting);
      await streamed;
      return reply;
    } finally {
      if (session.starting === starting) session.starting = null;
    }
  }

  /** A run the SDK started from a queued message: only its stream reports it. */
  private async follow(sessionId: string, session: Session, run: Run, parentOwner: TurnOwner, summary = false): Promise<Record<string, unknown>> {
    if (this.sessions.get(sessionId) !== session) {
      void cancelRun(run);
      throw unknownSession();
    }
    if (parentOwner.cancelled) {
      await cancelRun(run);
      this.checkSession(sessionId, session);
      return { stopReason: "cancelled" };
    }
    const owner: TurnOwner = { cancelled: false, summary };
    session.turn = owner;
    const totals: Record<string, number> = {};
    const streamed = (async () => {
      for await (const message of run.stream()) {
        if (this.sessions.get(sessionId) !== session || owner.cancelled || session.turn !== owner) break;
        if (message.type === "usage") {
          // SDKUsageMessage covers one turn; RunResult.usage covers the whole run.
          for (const [key, count] of Object.entries(promptUsage(message.usage) ?? {})) totals[key] = (totals[key] ?? 0) + count;
        } else {
          for (const acp of streamMessageUpdates(message)) this.options.notify(sessionId, acp);
        }
      }
    })().catch(() => {});
    try {
      const reply = await this.finish(sessionId, session, run, owner);
      this.checkSession(sessionId, session);
      await streamed;
      this.checkSession(sessionId, session);
      if (!reply.usage && Object.keys(totals).length) reply.usage = totals;
      return reply;
    } finally {
      if (session.turn === owner) session.turn = null;
    }
  }

  private async finish(sessionId: string, session: Session, run: Run, owner: TurnOwner): Promise<Record<string, unknown>> {
    let done: Promise<RunResult>;
    try {
      done = run.wait();
    } catch (error) {
      if (session.starting === owner) session.starting = null;
      if (isCorruptCheckpointError(error)) this.discard(sessionId, session);
      throw asBridgeError(error, run.requestId);
    }
    const active: ActiveRun = { owner, run, done };
    session.active = active;
    if (session.starting === owner) session.starting = null;
    let result: RunResult;
    try {
      result = await active.done;
    } catch (error) {
      if (isCorruptCheckpointError(error)) this.discard(sessionId, session);
      throw asBridgeError(error, run.requestId);
    } finally {
      if (session.active === active) session.active = null;
    }
    this.checkSession(sessionId, session);
    if (result.status === "error") {
      const corrupt = isCorruptCheckpointError(result.error?.message);
      if (corrupt) this.discard(sessionId, session);
      const requestId = result.requestId ?? run.requestId;
      throw new BridgeError(-32000, result.error?.message || "Grok Build stopped with an error.", {
        grokBuild: corrupt ? "corrupt_checkpoint" : "run_error",
        ...(result.error?.code ? { code: result.error.code } : {}),
        ...(requestId ? { requestId } : {}),
      });
    }
    const usage = promptUsage(result.usage);
    return { stopReason: result.status === "cancelled" ? "cancelled" : "end_turn", ...(usage ? { usage } : {}) };
  }

  close(sessionId: unknown): void {
    if (typeof sessionId === "string") this.loading.delete(sessionId);
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (!session) return;
    this.discard(sessionId as string, session);
  }

  /** Closes `session` and removes its map entry only if it is still the registered session for `sessionId`. */
  private discard(sessionId: string, session: Session): void {
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    if (session.starting) session.starting.cancelled = true;
    if (session.turn) session.turn.cancelled = true;
    const active = session.active;
    if (active) {
      active.owner.cancelled = true;
      active.cancelling ??= cancelRun(active.run);
    }
    try { session.agent.close(); } catch { /* already closed */ }
  }

  async closeAll(): Promise<void> {
    this.loading.clear();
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
