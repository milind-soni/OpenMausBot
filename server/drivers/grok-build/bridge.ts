// The Grok Build engine process: an ACP agent on stdio (newline-delimited JSON-RPC) whose sessions run on the official
// `@cursor/sdk`. OpenMausBot starts it like any ACP engine, so the bot box, engine homes and its MCP servers apply.
//   bridge.js [--sandbox on|off] [--auto-review on|off] [--settings user,team,…] [--model <id>] [--sdk-dir <dir>]
//   bridge.js login [--sdk-dir <dir>]   the SDK's own browser sign-in; the minted key goes to $OMB_GROK_BUILD_DIR/pending.json only
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CursorConfigureOptions, SettingSource, StoredSdkCredentials } from "@cursor/sdk";
import { readStdioLines } from "../../stdio-lines.ts";
import { followParent } from "../follow-parent.ts";
import { AgentHost, BridgeError, type GrokBuildSdk, type GrokBuildToolSelection } from "./agent-host.ts";
import { renameSyncWithRetry, rmSyncWithRetry } from "./fs-retry.ts";

const KEY_ENV = ["GROK_BUILD_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"];
const SETTING_SOURCES: readonly SettingSource[] = ["project", "user", "team", "mdm", "plugins"];
export const LOGIN_LINK_PREFIX = "Open a browser and navigate to this link: ";

interface SdkModule extends GrokBuildSdk {
  Cursor: NonNullable<GrokBuildSdk["Cursor"]> & { auth: { login(options: Record<string, unknown>): Promise<{ apiKey: string; email?: string; apiKeyExpiresAtMs: number }> } };
  configureCursorSdk(options: CursorConfigureOptions): void;
}

/** Node reads NODE_USE_ENV_PROXY for node:http and node:https from 24.5 on (fetch alone from 24.0). */
const envProxyRoutes = (() => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 5);
})();

/** The SDK from OpenMausBot's native module folder (outside the app archive), else beside this file. A test's fake module
 * is only ever named by the test harness itself. */
function loadSdk(sdkDir: string | undefined, fake: string | undefined): SdkModule {
  if (fake) return createRequire(import.meta.url)(fake) as SdkModule;
  const anchor = sdkDir ? join(sdkDir, "node_modules", "openmausbot-grok-build-anchor.js") : import.meta.url;
  const sdk = createRequire(anchor)("@cursor/sdk") as SdkModule;
  // Cursor SDK 1.7.0's HTTP/2 transport ignores NODE_USE_ENV_PROXY; its public HTTP/1.1 switch uses Node's proxy-aware client.
  if (process.env.NODE_USE_ENV_PROXY === "1") {
    // An older Node would send the switch's requests straight out, past the box's gate: refuse rather than bypass it.
    if (!envProxyRoutes) throw new Error(`Node ${process.versions.node} cannot route node:http through NODE_USE_ENV_PROXY; this engine needs Node 24.5 or later to stay inside the bot box's gate`);
    sdk.configureCursorSdk({ local: { useHttp1ForAgent: true } });
  }
  return sdk;
}

function settingSources(value: string | undefined): SettingSource[] {
  return (value ?? "").split(",").map((part) => part.trim()).filter((part): part is SettingSource => (SETTING_SOURCES as readonly string[]).includes(part));
}

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function toolSelection(params: Record<string, any>): GrokBuildToolSelection {
  const meta = params?._meta?.grokBuild ?? {};
  const names = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : undefined;
  const tools = names(meta.tools), disallowedTools = names(meta.disallowedTools);
  return { ...(tools ? { tools } : {}), ...(disallowedTools ? { disallowedTools } : {}) };
}

async function login(sdk: SdkModule, directory: string | undefined): Promise<void> {
  if (!directory) throw new Error("login needs OMB_GROK_BUILD_DIR");
  const out = join(directory, "pending.json");
  // The SDK's own login: browser sign-in, then one named, expiring API key minted for this sign-in. The key is written
  // to OpenMausBot's file for this instance and nowhere else (not the SDK's default ~/.cursor/sdk/auth.json).
  const store = {
    load: async () => undefined,
    clear: async () => { rmSyncWithRetry(out); },
    save: async (credentials: StoredSdkCredentials) => {
      const staged = `${out}.${process.pid}.tmp`;
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(staged, JSON.stringify(credentials), { mode: 0o600, flag: "w" });
        if (process.platform !== "win32") chmodSync(staged, 0o600);
        renameSyncWithRetry(staged, out);
      } catch (error) {
        try {
          rmSyncWithRetry(staged);
        } catch {
        }
        throw error;
      }
    },
  };
  await sdk.Cursor.auth.login({
    store,
    openBrowser: false,
    apiKeyName: "OpenMausBot",
    onLoginUrl: (url: string) => { process.stdout.write(`${LOGIN_LINK_PREFIX}${url}\n`); },
  });
  process.stdout.write("Signed in.\n");
}

async function serve(sdk: SdkModule, options: { sandbox: boolean; autoReview: boolean; settings: SettingSource[]; model: string }): Promise<void> {
  const host = new AgentHost({
    sdk,
    policy: { sandbox: options.sandbox, autoReview: options.autoReview, settingSources: options.settings },
    storeDir: join(process.env.HOME || process.env.USERPROFILE || homedir(), ".grok-build", "agents"),
    defaultModel: options.model,
    notify: (sessionId, update) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }),
  });
  const handle = async (method: string, params: Record<string, any>): Promise<unknown> => {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: false },
            mcpCapabilities: { http: true, sse: true },
            // The host only sends `session/close` when the agent declares it, and a shared bridge process gives a closed
            // session's memory back only by closing it (or by exiting): without this, closed sessions pile up until the
            // process dies of its own heap.
            sessionCapabilities: { close: {} },
            _meta: { "grokBuild.steer": true },
          },
          authMethods: [{ id: "openmausbot-key", name: "OpenMausBot", description: "The key OpenMausBot holds for this Grok Build account." }],
        };
      case "authenticate":
        host.authenticate(params?._meta?.apiKey);
        return {};
      case "session/new": {
        const sessionId = await host.newSession(params?.cwd, params?.mcpServers, toolSelection(params));
        return { sessionId, ...host.state(sessionId) };
      }
      case "session/load":
        await host.loadSession(params?.sessionId, params?.cwd, params?.mcpServers, toolSelection(params));
        return host.state(params?.sessionId);
      case "session/set_model":
        return host.setModel(params?.sessionId, params?.modelId);
      case "session/set_mode":
        return host.setMode(params?.sessionId, params?.modeId);
      case "session/set_config_option":
        return host.setConfigOption(params?.sessionId, params?.configId, params?.value);
      case "session/prompt":
        return host.prompt(params?.sessionId, params?.prompt);
      case "_x.ai/compact_conversation":
      case "x.ai/compact_conversation":
        return host.summarize(params?.sessionId);
      case "session/close":
        host.close(params?.sessionId);
        return {};
      default:
        throw new BridgeError(-32601, `Method not found: ${method}`);
    }
  };
  readStdioLines(process.stdin, (line) => {
    let message: { id?: unknown; method?: unknown; params?: unknown };
    try { message = JSON.parse(line); } catch { return; }
    if (typeof message.method !== "string") return;
    const method = message.method;
    if (message.id === undefined) {
      if (method === "session/cancel") void host.cancel((message.params as { sessionId?: unknown } | undefined)?.sessionId);
      return;
    }
    const id = message.id;
    handle(method, (message.params ?? {}) as Record<string, any>).then(
      (result) => write({ jsonrpc: "2.0", id, result }),
      (error: unknown) => {
        const failure = error instanceof BridgeError ? error : new BridgeError(-32603, error instanceof Error ? error.message : String(error));
        write({ jsonrpc: "2.0", id, error: { code: failure.code, message: failure.message, ...(failure.data ? { data: failure.data } : {}) } });
      },
    );
  }, () => { void host.closeAll().finally(() => process.exit(0)); });
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      sandbox: { type: "string" },
      "auto-review": { type: "string" },
      settings: { type: "string" },
      model: { type: "string" },
      "sdk-dir": { type: "string" },
      "sdk-module": { type: "string" },
    },
  });
  // Keys reach this process only through `authenticate`; one in the environment would reach every shell command too.
  for (const name of KEY_ENV) delete process.env[name];
  followParent();
  const sdk = loadSdk(values["sdk-dir"], values["sdk-module"]);
  if (positionals[0] === "login") {
    await login(sdk, process.env.OMB_GROK_BUILD_DIR);
    process.exit(0);
  }
  await serve(sdk, {
    sandbox: values.sandbox !== "off",
    autoReview: values["auto-review"] !== "off",
    settings: settingSources(values.settings),
    model: values.model || "default",
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`grok-build: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
