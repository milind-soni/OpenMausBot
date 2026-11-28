// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  connected: true,
  mountedFrames: [] as Array<{ doc: unknown; fill?: boolean; callRpc?: (m: string, p: Record<string, unknown>) => Promise<unknown> }>,
}));

vi.mock("@/lib/connected-apps", () => ({
  connectorStatusMemory: () => ({
    authoritative: true,
    services: {
      notion: {
        connected: fixture.connected,
        accounts: [],
      },
    },
  }),
  preloadConnectedApps: async () => ({
    authoritative: true,
    refused: false,
    services: {
      notion: {
        connected: fixture.connected,
        accounts: [],
      },
    },
  }),
}));

vi.mock("@/lib/connector-status", () => ({
  hasActiveConnection: (service?: { connected?: boolean }) => service?.connected === true,
  accountToReconnect: () => undefined,
}));

vi.mock("@/lib/app-catalog-cache", () => ({
  appCatalogMemory: () => null,
}));

vi.mock("@/state/store-select", () => ({
  useStoreSelector: (select: (state: unknown) => unknown) => select({ pluginsOpen: false }),
  useStoreDispatch: () => vi.fn(),
}));

vi.mock("../AppTile", () => ({
  AppTileView: ({ card }: { card: { label: string } }) =>
    createElement("div", { "data-mock-plugin-connect": card.label }, `Connect ${card.label}`),
}));

vi.mock("../app/AppFrame", () => ({
  AppFrame: (props: {
    doc: unknown;
    fill?: boolean;
    callRpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  }) => {
    fixture.mountedFrames.push(props);
    return createElement("div", { "data-mock-app-frame": "mounted" });
  },
}));

import { setRelayLink } from "@/lib/relay-server";
import { PluginPage } from "./PluginPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  });
}

afterEach(() => {
  fixture.connected = true;
  fixture.mountedFrames.length = 0;
  setRelayLink(null);
  document.body.innerHTML = "";
});

it("loads plugin document, prompts to connect missing connector, and mounts AppFrame with plugin RPC when connected", async () => {
  const rpcRequests: unknown[] = [];
  setRelayLink({
    close: () => undefined,
    fetch: async (path, request) => {
      const method = request?.method ?? "GET";
      if (path === "/api/ui-plugins/notion/document?botId=bot-1" && method === "GET") {
        return jsonResponse({
          v: 1,
          messageId: "plugin:notion",
          rev: 1,
          srcdoc: "<!doctype html><html><body>Notion</body></html>",
          csp: "default-src 'none'",
          network: { connect: [], resources: [] },
          can: { serverTools: false, serverResources: false, message: false, openLinks: true, modelContext: false, state: true, pluginConnectors: ["notion"] },
        });
      }
      if (path === "/api/bots/bot-1/ui-plugins/notion/rpc" && method === "POST") {
        const body = JSON.parse(new TextDecoder().decode(request!.body!));
        rpcRequests.push(body);
        return jsonResponse({ value: "pinned-page" });
      }
      return jsonResponse({}, 404);
    },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  fixture.connected = false;
  await act(async () => {
    root.render(createElement(PluginPage, { botId: "bot-1", pluginId: "notion" }));
  });
  await flush();

  expect(host.textContent).toContain("Connect Notion");
  expect(fixture.mountedFrames).toHaveLength(0);

  fixture.connected = true;
  await act(async () => {
    root.render(createElement(PluginPage, { botId: "bot-1", pluginId: "other" }));
  });
  await act(async () => {
    root.render(createElement(PluginPage, { botId: "bot-1", pluginId: "notion" }));
  });
  await flush();

  expect(host.querySelector('[data-mock-app-frame="mounted"]')).toBeTruthy();
  expect(fixture.mountedFrames[0]!.fill).toBe(true);

  const outcome = await fixture.mountedFrames[0]!.callRpc!("mausbot/state/get", { key: "pageId" });
  expect(outcome).toEqual({ ok: true, result: { value: "pinned-page" } });
  expect(rpcRequests).toEqual([{ method: "mausbot/state/get", params: { key: "pageId" } }]);
});

it("offers inline install when plugin is not yet installed on this server", async () => {
  let installed = false;
  setRelayLink({
    close: () => undefined,
    fetch: async (path, request) => {
      const method = request?.method ?? "GET";
      if (path === "/api/ui-plugins/notion/document?botId=bot-1" && method === "GET") {
        if (!installed) {
          return jsonResponse({ error: "Plugin is not installed.", code: "plugin_not_installed" }, 404);
        }
        return jsonResponse({
          v: 1,
          messageId: "plugin:notion",
          rev: 1,
          srcdoc: "<!doctype html><html><body>Notion</body></html>",
          csp: "default-src 'none'",
          network: { connect: [], resources: [] },
          can: { serverTools: false, serverResources: false, message: false, openLinks: true, modelContext: false, state: true },
        });
      }
      if (path === "/api/ui-plugins/notion/install" && method === "POST") {
        installed = true;
        return jsonResponse({
          plugin: { id: "notion", version: "0.1.0", name: "Notion", description: "Notion", uses: ["state"], installed: true },
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(createElement(PluginPage, { botId: "bot-1", pluginId: "notion" }));
  });
  await flush();

  const installBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent === "Install");
  expect(installBtn).toBeTruthy();

  await act(async () => {
    installBtn!.click();
  });
  await flush();

  expect(installed).toBe(true);
  expect(host.querySelector('[data-mock-app-frame="mounted"]')).toBeTruthy();
});
