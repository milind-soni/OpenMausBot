// The Copilot sessions of one engine process, and OpenMausBot's ACP requests about them.
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { CopilotChat, type ChatClient } from "./chat.ts";
import { copilotServers } from "./mcp-servers.ts";
import { readCatalogue, type ModelCatalogue } from "./models.ts";
import { CopilotOneShot } from "./one-shot.ts";
import { openElsewhere } from "./open-elsewhere.ts";
import type { PermissionChoice } from "./requests.ts";
import { asBridgeError, BridgeError, copilotError, failureKind, stopCopilot, within, type CopilotSdk } from "./sdk.ts";
import { ACCESS_LEVELS } from "./session-options.ts";
import { copilotUserSettings } from "./user-settings.ts";

/** The name OpenMausBot's own short texts are asked for under. */
const ONE_SHOT_CLIENT = "openmausbot_memory";
const CLOSE_MS = 4_000;
const OPEN_ELSEWHERE = "This conversation is open in another GitHub Copilot client, such as the Copilot CLI. Close it there, then send your message again.";
const SIGNED_OUT = "GitHub Copilot is not signed in.";

/** OpenMausBot, at the other end of the connection. */
export interface AcpPeer {
  notify(method: string, params: Record<string, unknown>): void;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

type Params = Record<string, unknown>;
type Conversation = CopilotChat | CopilotOneShot;

const text = (value: unknown) => typeof value === "string" ? value : "";
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

/** Servers the agents of a project bring. Copilot marks agents of the person's own, of plugins and of a company. */
async function projectServers(client: CopilotClient, cwd: string): Promise<string[]> {
  const { agents } = await client.rpc.agents.discover({ projectPaths: [cwd] });
  const names = agents.flatMap(({ source, mcpServers }) => source === undefined || source === "project" || source === "inherited" ? Object.keys(mcpServers ?? {}) : []);
  return [...new Set(names)];
}

export interface CopilotHostOptions {
  sdk: CopilotSdk;
  client: Promise<CopilotClient>;
  env: NodeJS.ProcessEnv;
  peer: AcpPeer;
}

export class CopilotHost {
  readonly #sdk: CopilotSdk;
  readonly #client: Promise<CopilotClient>;
  readonly #env: NodeJS.ProcessEnv;
  readonly #peer: AcpPeer;
  readonly #conversations = new Map<string, Conversation>();
  #catalogue: Promise<ModelCatalogue>;
  #oneShot = false;

  constructor({ sdk, client, env, peer }: CopilotHostOptions) {
    this.#sdk = sdk;
    this.#client = client;
    this.#env = env;
    this.#peer = peer;
    this.#catalogue = this.#readModels();
  }

  /** Answers a request, or throws the BridgeError to answer with. */
  async request(method: string, params: Params): Promise<unknown> {
    try {
      switch (method) {
        case "initialize": return this.#initialize(params);
        case "session/new": return await this.#newSession(params);
        case "session/load": return await this.#loadSession(params);
        case "session/set_config_option": return await this.#setOption(params);
        case "session/prompt": return await this.#prompt(params);
        case "session/close": return await this.#closeSession(params);
      }
    } catch (error) {
      throw asBridgeError(error);
    }
    throw new BridgeError(-32601, `Method not found: ${method}`);
  }

  notified(method: string, params: Params): void {
    if (method === "session/cancel") void this.#conversations.get(text(params.sessionId))?.stop();
  }

  async closeAll(): Promise<void> {
    const closing = Promise.allSettled([...this.#conversations.values()].map((conversation) => conversation.close()));
    this.#conversations.clear();
    await within(closing, CLOSE_MS, "The chats did not close in time.").catch(() => {});
    await this.#client.then(stopCopilot, () => {});
  }

  #initialize(params: Params): unknown {
    this.#oneShot = record(params.clientInfo).name === ONE_SHOT_CLIENT;
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { close: {} },
        _meta: { "copilot.steer": true },
      },
      authMethods: [],
    };
  }

  async #newSession(params: Params): Promise<unknown> {
    const { id, configOptions } = await this.#open(params);
    return { sessionId: id, configOptions };
  }

  async #loadSession(params: Params): Promise<unknown> {
    const id = text(params.sessionId);
    // One that is live here is opened again for its new servers or instructions.
    await this.#closeSession(params);
    if (await openElsewhere(await this.#client, this.#env, id)) throw new BridgeError(-32602, OPEN_ELSEWHERE);
    try {
      return { configOptions: (await this.#open(params, id)).configOptions };
    } catch (error) {
      if (failureKind(error) !== "session_missing") throw error;
      throw new BridgeError(-32602, `Session "${id}" not found`, { sessionId: id });
    }
  }

  async #open(params: Params, resume?: string): Promise<Conversation> {
    const client = await this.#client;
    const cwd = text(params.cwd) || process.cwd();
    const models = await this.#models();
    const conversation = this.#oneShot
      ? new CopilotOneShot({ client, cwd, models, update: (update) => this.#peer.notify("session/update", { sessionId: conversation.id, update }) })
      : await this.#openChat(client, cwd, models, params, resume);
    this.#conversations.set(conversation.id, conversation);
    return conversation;
  }

  async #openChat(client: CopilotClient, cwd: string, models: ModelCatalogue, params: Params, resume?: string): Promise<CopilotChat> {
    const [{ settings }, withheld] = await Promise.all([client.rpc.user.settings.get(), projectServers(client, cwd)]);
    const { servers, nameOf } = copilotServers(params.mcpServers);
    const system = text(record(record(params._meta).copilot).system);
    const chat: CopilotChat = new CopilotChat({
      sdk: this.#sdk, client, models, mcpServerName: nameOf, person: this.#person(() => chat.id),
      setup: { cwd, servers, projectServers: withheld, user: copilotUserSettings(settings), ...(system ? { system } : {}) },
    });
    await chat.open(resume);
    return chat;
  }

  #person(id: () => string): ChatClient {
    // A request OpenMausBot cannot put to anyone counts as unanswered.
    const ask = async (method: string, params: Params) => record(await this.#peer.request(method, { sessionId: id(), ...params }).catch(() => null));
    return {
      update: (update) => this.#peer.notify("session/update", { sessionId: id(), update }),
      notice: (message) => this.#peer.notify("_copilot/notice", { sessionId: id(), message }),
      permission: async ({ toolCall }, options): Promise<PermissionChoice | undefined> => {
        const outcome = record((await ask("session/request_permission", { toolCall, options })).outcome);
        return outcome.outcome === "selected" ? options.find(({ optionId }) => optionId === outcome.optionId)?.optionId : undefined;
      },
      ask: async (questions) => {
        const reply = await ask("_copilot/ask", { questions });
        return reply.answers ? { answers: record(reply.answers) as Record<string, string>, text: text(reply.text) } : null;
      },
    };
  }

  #conversation(params: Params): Conversation {
    const conversation = this.#conversations.get(text(params.sessionId));
    if (!conversation) throw new BridgeError(-32602, "This GitHub Copilot session is not open.");
    return conversation;
  }

  async #setOption(params: Params): Promise<unknown> {
    const conversation = this.#conversation(params);
    const value = text(params.value);
    switch (params.configId) {
      case "model": conversation.pickModel(value); break;
      case "reasoning_effort": conversation.pickLevel(value); break;
      case "mode": {
        const level = ACCESS_LEVELS.find(({ id }) => id === value)?.id;
        if (!level) throw new BridgeError(-32602, `GitHub Copilot has no access mode ${value}.`);
        await conversation.setAccess(level);
        break;
      }
      case "pictures": await conversation.setPictures(value === "on"); break;
      default: throw new BridgeError(-32602, `GitHub Copilot has no setting ${text(params.configId)}.`);
    }
    return { configOptions: conversation.configOptions };
  }

  async #prompt(params: Params): Promise<unknown> {
    const conversation = this.#conversation(params);
    try {
      return await conversation.prompt(params.prompt);
    } catch (error) {
      const failure = asBridgeError(error);
      const kind = failure.data?.copilot;
      const refused = kind === "login_refused" || kind === "account_refused";
      // A model of the person's own refuses with its provider's word, which is not about the GitHub account.
      if (conversation.ownModel) throw refused ? copilotError("other", failure.message) : failure;
      // Copilot words a missing sign-in like any other refusal of the model's.
      const signedOut = (refused || kind === "other")
        && await (await this.#client).getAuthStatus().then((status) => !status.isAuthenticated, () => false);
      throw signedOut ? copilotError("signed_out", SIGNED_OUT) : failure;
    }
  }

  async #closeSession(params: Params): Promise<unknown> {
    const id = text(params.sessionId);
    const conversation = this.#conversations.get(id);
    this.#conversations.delete(id);
    await conversation?.close();
    return {};
  }

  /** Read as the process starts. A list that did not come is asked for again, for the next chat. */
  async #models(): Promise<ModelCatalogue> {
    const known = await this.#catalogue;
    if (known.unlisted) this.#catalogue = this.#readModels();
    return known;
  }

  #readModels(): Promise<ModelCatalogue> {
    const reading = this.#client.then((client) => readCatalogue(client, this.#env));
    reading.catch(() => {});
    return reading;
  }
}
