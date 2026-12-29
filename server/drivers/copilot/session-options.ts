// How a Copilot session is opened: a chat's, and a one-shot's that may use nothing but the model.
import type { CopilotClient, CopilotSession, CreateSessionOptions, MCPServerConfig, SessionEventHandler, SessionInteractionOptions, SessionOptionsBase, SessionPermissionOptions } from "@microsoft/copilot-sdk";
import { CLIENT_NAME } from "./sdk.ts";
import type { CopilotUserSettings } from "./user-settings.ts";

export type AccessLevel = "ask" | "edits" | "auto" | "full";
export const ACCESS_LEVELS: ReadonlyArray<{ id: AccessLevel; label: string }> = [
  { id: "ask", label: "Ask" }, { id: "edits", label: "Auto-accept edits" }, { id: "auto", label: "Approve for me" }, { id: "full", label: "Full access" },
];
/** A turn here ends when Copilot does, and it is not started again by what it left running. */
const BACKGROUND_COMMANDS = `Commands you leave running in the background do not bring you back when they finish. When you need a result, wait for it with ${process.platform === "win32" ? "read_powershell" : "read_bash"} before you end your turn.`;

export interface ChatHandlers {
  onEvent: SessionEventHandler;
  onPermission: NonNullable<SessionPermissionOptions["onRequest"]>;
  onElicitation: NonNullable<SessionInteractionOptions["onElicitationRequest"]>;
  onUserInput: NonNullable<SessionInteractionOptions["onUserInputRequest"]>;
  onPlan: NonNullable<SessionInteractionOptions["onExitPlanModeRequest"]>;
}

export interface ChatSetup {
  cwd: string;
  system?: string;
  servers: Record<string, MCPServerConfig>;
  /** Servers the project's own agents bring, which Copilot would start unasked. */
  projectServers: string[];
  user: CopilotUserSettings;
}

/** What Copilot may load from the project itself. Security: hooks, language servers and the MCP servers of a project's
 * agents run programs the project names, without asking, so they wait until the project is trusted. */
export const projectPrograms = (trusted: boolean) => ({
  hooks: { enableRepositoryHooks: trusted },
  tools: { excludedTools: trusted ? [] : ["lsp"] },
});

export function chatOptions(setup: ChatSetup, handlers: ChatHandlers, sandbox: boolean): SessionOptionsBase {
  const { user } = setup;
  const { hooks, tools } = projectPrograms(false);
  return {
    clientName: CLIENT_NAME,
    workingDirectory: setup.cwd,
    enableConfigDiscovery: true,
    extensions: { requireRepositoryTrust: true },
    // A company's rules reach a session only when its host asks for them.
    github: { fetchManagedSettings: true },
    systemMessage: { mode: "append", content: [setup.system, BACKGROUND_COMMANDS].filter(Boolean).join("\n\n") },
    events: { streaming: true, includeSubAgentStreamingEvents: false, onEvent: handlers.onEvent },
    permissions: { mode: "manual", onRequest: handlers.onPermission, ...(sandbox && user.sandbox ? { sandbox: user.sandbox } : {}) },
    interaction: {
      askUserVariant: "elicitation",
      onElicitationRequest: handlers.onElicitation,
      onUserInputRequest: handlers.onUserInput,
      onExitPlanModeRequest: handlers.onPlan,
      ...(user.continueOnAutoMode ? { onAutoModeSwitchRequest: () => "yes" as const } : {}),
    },
    mcp: { servers: setup.servers, disabledServers: setup.projectServers },
    skills: { enabled: true, directories: user.skillDirectories, disabledSkills: user.disabledSkills },
    git: { coauthorEnabled: user.coauthor },
    state: { memory: { enabled: user.memory } },
    tools: {
      ...tools,
      imageGeneration: { enabled: user.imageGeneration },
      ...(user.programmaticToolCalling === undefined ? {} : { programmaticToolCalling: { enabled: user.programmaticToolCalling } }),
    },
    hooks,
  };
}

/** Copilot's own GitHub server, which it adds to every session. */
const GITHUB_SERVER = "github-mcp-server";

/** The model alone: no tools, servers, skills, hooks, instructions or memory. */
async function bareOptions(client: CopilotClient, cwd: string, onEvent: SessionEventHandler): Promise<CreateSessionOptions> {
  const { servers } = await client.rpc.mcp.discover({ workingDirectory: cwd });
  return {
    clientName: CLIENT_NAME,
    workingDirectory: cwd,
    enableConfigDiscovery: false,
    github: { fetchManagedSettings: true },
    systemMessage: { mode: "replace", content: "Do what the message asks and reply with the result only." },
    events: { streaming: true, onEvent },
    permissions: { mode: "manual", onRequest: () => ({ kind: "user-not-available" }) },
    mcp: { servers: {}, disabledServers: [GITHUB_SERVER, ...servers.map(({ name }) => name)] },
    skills: { enabled: false },
    instructions: { skipCustomInstructions: true },
    state: { memory: { enabled: false }, infiniteSessions: { enabled: false }, skipEmbeddingRetrieval: true, enableCrossSessionStore: false },
    tools: { availableTools: [] },
    hooks: { enableRepositoryHooks: false, enableHostHooks: false },
  };
}

/** Runs `use` on a session that is gone from the disk before this returns. */
export async function inBareSession<T>(client: CopilotClient, cwd: string, onEvent: SessionEventHandler, use: (session: CopilotSession) => Promise<T>): Promise<T> {
  const session = await client.createSession(await bareOptions(client, cwd, onEvent));
  try {
    return await use(session);
  } finally {
    await session.disconnect().catch(() => {});
    await client.deleteSession(session.sessionId).catch(() => {});
  }
}
