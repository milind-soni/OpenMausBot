import { CONNECTOR_SLUG_PATTERN } from "../../packages/phone-protocol/src/wire.ts";
import { RPC_HOST_REFUSED, RPC_INVALID_PARAMS } from "../../shared/app-frame/bridge.ts";
import {
  isValidConnectorToolName,
  pluginHasUse,
  UI_PLUGIN_LIMITS,
  type UiPluginConnectorAccount,
  type UiPluginConnectorAccountsResult,
  type UiPluginConnectorCallResult,
  type UiPluginManifest,
} from "../../shared/ui-plugins.ts";
import * as composio from "../composio.ts";
import type { AppConfig } from "../config.ts";
import { toolData } from "../connected-reads.ts";
import { parseMcpResponse } from "../connector-tools-list.ts";
import type { RequestAuth } from "../request-auth.ts";

const MULTI_EXECUTE = "COMPOSIO_MULTI_EXECUTE_TOOL";
const INIT_ID = "omb-ui-plugin-init";
const CALL_ID = "omb-ui-plugin-call";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ConnectorGatewayAnswer {
  status: number;
  body: Record<string, unknown>;
}

export interface ConnectorGatewayDeps {
  getCfg: () => AppConfig;
  timeoutMs?: number;
  canAccessConnection?: (input: { auth: RequestAuth; app: string; accountId: string }) => Promise<boolean> | boolean;
  configured?: (cfg: AppConfig) => boolean;
  inventory?: (cfg: AppConfig) => Promise<composio.ConnectedServicesInventory>;
  relay?: (
    cfg: AppConfig,
    payload: unknown,
    transportSessionId: string | undefined,
    signal: AbortSignal,
  ) => Promise<{ status: number; bytes: Uint8Array; transportSessionId?: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(status: number, message: string, code = RPC_HOST_REFUSED, data?: Record<string, unknown>): ConnectorGatewayAnswer {
  return {
    status,
    body: {
      error: {
        code,
        message,
        ...(data ? { data } : {}),
      },
    },
  };
}

export function toolMatchesAppSlug(tool: string, app: string): boolean {
  if (tool.startsWith("COMPOSIO_") || tool.endsWith("_MANAGE_CONNECTIONS") || tool.endsWith("_WAIT_FOR_CONNECTIONS")) {
    return false;
  }
  const upper = app.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  const primary = /^[0-9]/.test(upper) ? `_${upper}_` : `${upper}_`;
  const compact = upper.replace(/_/g, "");
  const secondary = /^[0-9]/.test(compact) ? `_${compact}_` : `${compact}_`;
  return tool.startsWith(primary) || tool.startsWith(secondary);
}

function classifyToolFailure(message: string): string {
  const lower = message.toLowerCase();
  if (/too large|shortened|size limit/.test(lower)) return "response_too_large";
  if (/invalid[_ ]grant|unauthori[sz]ed|unauthenticated|expired|401|reconnect|no connected account|not active/.test(lower)) {
    return "reconnect_required";
  }
  if (/403|forbidden|permission|access denied|insufficient/.test(lower)) return "connection_access_denied";
  if (/404|object_not_found|not found/.test(lower)) return "not_found";
  return "provider_read_failed";
}

export function createPluginConnectorGateway(deps: ConnectorGatewayDeps) {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const isConfigured = deps.configured ?? ((cfg: AppConfig) => composio.configured(cfg));
  const loadInventory = deps.inventory ?? ((cfg: AppConfig) => composio.sharedConnectedInventory(cfg, { fresh: true }));
  const relayMcp = deps.relay ?? ((cfg: AppConfig, payload: unknown, transportSessionId: string | undefined, signal: AbortSignal) =>
    composio.relayMcp(cfg, payload as never, transportSessionId, undefined, signal));

  async function resolveAccounts(input: {
    auth: RequestAuth;
    app: string;
  }): Promise<
    | { ok: true; connected: boolean; reconnectRequired: boolean; accounts: UiPluginConnectorAccount[] }
    | { ok: false; answer: ConnectorGatewayAnswer }
  > {
    const cfg = deps.getCfg();
    if (!isConfigured(cfg)) {
      return { ok: false, answer: refuse(503, `${input.app} is unavailable.`, RPC_HOST_REFUSED, { code: "unavailable" }) };
    }
    let services: composio.ConnectedServicesInventory["services"];
    try {
      ({ services } = await loadInventory(cfg));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, answer: refuse(503, msg, RPC_HOST_REFUSED, { code: classifyToolFailure(msg) }) };
    }

    const service = services[input.app];
    if (!service?.connected) {
      const needsReconnect = (service?.accounts ?? []).some(
        (entry) => !/^active$/i.test(entry.status) && !/^(initiated|initializing|pending)$/i.test(entry.status),
      ) || Boolean(service?.status && /^(expired|failed|revoked)$/i.test(service.status));
      return { ok: true, connected: false, reconnectRequired: needsReconnect, accounts: [] };
    }

    const rawAccounts = service.accounts ?? [];
    const activeAccounts = rawAccounts.filter((entry) => /^active$/i.test(entry.status));
    if (rawAccounts.length > 0 && activeAccounts.length === 0) {
      return { ok: true, connected: false, reconnectRequired: true, accounts: [] };
    }

    const qualifying: UiPluginConnectorAccount[] = [];
    for (const entry of activeAccounts) {
      const allowed = deps.canAccessConnection
        ? await deps.canAccessConnection({ auth: input.auth, app: input.app, accountId: entry.id })
        : true;
      if (allowed) {
        qualifying.push({
          id: entry.id,
          label: entry.alias?.trim() || entry.id,
          status: entry.status,
        });
      }
    }

    if (activeAccounts.length > 0 && qualifying.length === 0) {
      return {
        ok: false,
        answer: refuse(403, `You do not have access to this ${input.app} connection.`, RPC_HOST_REFUSED, {
          code: "connection_access_denied",
        }),
      };
    }

    if (qualifying.length === 0 && deps.canAccessConnection) {
      const allowed = await deps.canAccessConnection({ auth: input.auth, app: input.app, accountId: "default" });
      if (!allowed) {
        return {
          ok: false,
          answer: refuse(403, `You do not have access to this ${input.app} connection.`, RPC_HOST_REFUSED, {
            code: "connection_access_denied",
          }),
        };
      }
    }

    return { ok: true, connected: true, reconnectRequired: false, accounts: qualifying };
  }

  return {
    async accounts(input: {
      auth: RequestAuth;
      manifest: UiPluginManifest;
      params: Record<string, unknown>;
    }): Promise<ConnectorGatewayAnswer> {
      const app = input.params.app;
      if (typeof app !== "string" || !CONNECTOR_SLUG_PATTERN.test(app)) {
        return refuse(400, "A valid connector app slug is required.", RPC_INVALID_PARAMS);
      }
      if (!pluginHasUse(input.manifest.uses, `connector:${app}`)) {
        return refuse(409, `Plugin "${input.manifest.id}" did not declare "connector:${app}" in uses.`);
      }

      const resolved = await resolveAccounts({ auth: input.auth, app });
      if (!resolved.ok) return resolved.answer;

      const body: UiPluginConnectorAccountsResult = {
        app,
        connected: resolved.connected,
        ...(resolved.reconnectRequired ? { reconnectRequired: true } : {}),
        accountId: resolved.accounts.length === 1 ? resolved.accounts[0]!.id : resolved.accounts.length === 0 ? "default" : "",
        accounts: resolved.accounts,
      };
      return { status: 200, body: body as unknown as Record<string, unknown> };
    },

    async call(input: {
      auth: RequestAuth;
      manifest: UiPluginManifest;
      params: Record<string, unknown>;
    }): Promise<ConnectorGatewayAnswer> {
      const { app, tool, arguments: toolArgs, accountId } = input.params;
      if (typeof app !== "string" || !CONNECTOR_SLUG_PATTERN.test(app)) {
        return refuse(400, "A valid connector app slug is required.", RPC_INVALID_PARAMS);
      }
      if (!pluginHasUse(input.manifest.uses, `connector:${app}`)) {
        return refuse(409, `Plugin "${input.manifest.id}" did not declare "connector:${app}" in uses.`);
      }
      if (!isValidConnectorToolName(tool)) {
        return refuse(400, "A valid connector tool name is required.", RPC_INVALID_PARAMS);
      }
      if (!toolMatchesAppSlug(tool, app)) {
        return refuse(403, `Tool "${tool}" does not belong to connector "${app}".`);
      }
      if (toolArgs !== undefined && !isRecord(toolArgs)) {
        return refuse(400, "Connector arguments must be an object.", RPC_INVALID_PARAMS);
      }
      const argsObj = isRecord(toolArgs) ? toolArgs : {};
      if (Buffer.byteLength(JSON.stringify(argsObj)) > UI_PLUGIN_LIMITS.rpcArgumentsBytes) {
        return refuse(400, "Connector arguments exceed size limit.", RPC_INVALID_PARAMS);
      }
      if (accountId !== undefined && (typeof accountId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(accountId))) {
        return refuse(400, "Invalid accountId.", RPC_INVALID_PARAMS);
      }

      const resolved = await resolveAccounts({ auth: input.auth, app });
      if (!resolved.ok) return resolved.answer;
      if (!resolved.connected) {
        return refuse(
          503,
          resolved.reconnectRequired ? `${app} needs to be reconnected.` : `${app} is not connected.`,
          RPC_HOST_REFUSED,
          { code: resolved.reconnectRequired ? "reconnect_required" : "not_connected" },
        );
      }

      let selectedAccount: string | undefined;
      let selectedAccountId: string;
      if (resolved.accounts.length === 0) {
        if (accountId !== undefined && accountId !== "default") {
          return refuse(409, "The selected account is no longer available.", RPC_HOST_REFUSED, {
            code: "stale_account_selection",
          });
        }
        selectedAccount = undefined;
        selectedAccountId = "default";
      } else if (resolved.accounts.length === 1) {
        const only = resolved.accounts[0]!;
        if (accountId !== undefined && accountId !== only.id) {
          return refuse(409, "The selected account is no longer available.", RPC_HOST_REFUSED, {
            code: "stale_account_selection",
            accounts: resolved.accounts,
          });
        }
        selectedAccount = only.id;
        selectedAccountId = only.id;
      } else {
        if (!accountId) {
          return refuse(409, `Choose a ${app} account.`, RPC_HOST_REFUSED, {
            code: "account_selection_required",
            accounts: resolved.accounts,
          });
        }
        const matched = resolved.accounts.find((entry) => entry.id === accountId);
        if (!matched) {
          return refuse(409, "The selected account is no longer available.", RPC_HOST_REFUSED, {
            code: "stale_account_selection",
            accounts: resolved.accounts,
          });
        }
        selectedAccount = matched.id;
        selectedAccountId = matched.id;
      }

      const cfg = deps.getCfg();
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const init = await relayMcp(
          cfg,
          {
            jsonrpc: "2.0",
            id: INIT_ID,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "openmausbot-ui-plugin", version: "1" },
            },
          },
          undefined,
          signal,
        );
        if (init.status !== 200) {
          return refuse(502, `Connected apps relay answered HTTP ${init.status}.`, RPC_HOST_REFUSED, {
            code: "provider_read_failed",
          });
        }
        await relayMcp(
          cfg,
          { jsonrpc: "2.0", method: "notifications/initialized" },
          init.transportSessionId,
          signal,
        ).catch(() => undefined);

        const answer = await relayMcp(
          cfg,
          {
            jsonrpc: "2.0",
            id: CALL_ID,
            method: "tools/call",
            params: {
              name: MULTI_EXECUTE,
              arguments: {
                tools: [
                  {
                    tool_slug: tool,
                    arguments: argsObj,
                    ...(selectedAccount ? { account: selectedAccount } : {}),
                  },
                ],
              },
            },
          },
          init.transportSessionId,
          signal,
        );
        if (answer.status !== 200) {
          return refuse(502, `${tool} answered HTTP ${answer.status}.`, RPC_HOST_REFUSED, {
            code: "provider_read_failed",
          });
        }
        const frame = parseMcpResponse(new TextDecoder().decode(answer.bytes), CALL_ID);
        const data = toolData(tool, frame);
        const result: UiPluginConnectorCallResult = {
          app,
          accountId: selectedAccountId,
          data,
        };
        return { status: 200, body: result as unknown as Record<string, unknown> };
      } catch (error) {
        if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
          return refuse(504, `${tool} timed out.`, RPC_HOST_REFUSED, { code: "timeout" });
        }
        const message = error instanceof Error ? error.message : String(error);
        const code = classifyToolFailure(message);
        const status = code === "not_found" ? 404 : code === "response_too_large" || code === "reconnect_required" ? 503 : 502;
        return refuse(status, message, RPC_HOST_REFUSED, { code });
      }
    },
  };
}

export type PluginConnectorGateway = ReturnType<typeof createPluginConnectorGateway>;
