// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const dispatched: unknown[] = [];

vi.mock("@/lib/use-owner-or-admin", () => ({
  useOwnerOrAdmin: () => true,
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => (action: unknown) => dispatched.push(action),
}));

import { setRelayLink } from "@/lib/relay-server";
import type { Bot } from "@/state/store";
import { UiInterfaceSetting } from "./UiInterfaceSetting";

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
  dispatched.length = 0;
  setRelayLink(null);
  document.body.innerHTML = "";
});

const baseBot = {
  id: "bot-1",
  name: "Test Bot",
  yourAccess: "edit",
} as unknown as Bot;

it("selects the bundled Google Photos interface for this bot without installing a plugin", async () => {
  const calls: string[] = [];
  setRelayLink({ close: () => undefined, fetch: async (path) => {
    calls.push(path);
    return jsonResponse({ plugins: [] });
  } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(UiInterfaceSetting, { bot: baseBot })); });
  await flush();
  const tile = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Google Photos"));
  expect(tile).toBeTruthy();
  await act(async () => { tile!.click(); });
  expect(dispatched).toEqual([
    { type: "updateBot", botId: "bot-1", patch: { uiInterfaceLayout: "plugin:google-photos" } },
    { type: "showBotInterface", botId: "bot-1", keepSettingsOpen: true },
  ]);
  expect(calls).toEqual(["/api/ui-plugins"]);
  await act(async () => { root.unmount(); });
});

it("lists catalog plugin tiles, installs on first pick, and toggles layout on subsequent clicks", async () => {
  const installedCalls: string[] = [];
  setRelayLink({
    close: () => undefined,
    fetch: async (path, request) => {
      const method = request?.method ?? "GET";
      if (path === "/api/ui-plugins" && method === "GET") {
        return jsonResponse({
          plugins: [
            {
              id: "obsidian",
              version: "0.1.0",
              name: "Obsidian",
              description: "Browse vault notes",
              uses: ["state"],
              installed: false,
            },
          ],
        });
      }
      if (path === "/api/ui-plugins/obsidian/install" && method === "POST") {
        installedCalls.push(path);
        return jsonResponse({
          plugin: {
            id: "obsidian",
            version: "0.1.0",
            name: "Obsidian",
            description: "Browse vault notes",
            uses: ["state"],
            installed: true,
            installedVersion: "0.1.0",
          },
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(createElement(UiInterfaceSetting, { bot: baseBot }));
  });
  await flush();

  const tile = Array.from(host.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Obsidian"),
  );
  expect(tile).toBeTruthy();
  expect(host.querySelector('[aria-label="Install Obsidian"]')).toBeTruthy();

  await act(async () => {
    tile!.click();
  });
  await flush();

  expect(installedCalls).toEqual(["/api/ui-plugins/obsidian/install"]);
  expect(dispatched).toEqual([
    { type: "updateBot", botId: "bot-1", patch: { uiInterfaceLayout: "plugin:obsidian" } },
    { type: "showBotInterface", botId: "bot-1", keepSettingsOpen: true },
  ]);
  expect(host.querySelector('[aria-label="Install Obsidian"]')).toBeNull();

  // Subsequent click on installed plugin toggles without calling install again
  await act(async () => {
    root.render(
      createElement(UiInterfaceSetting, {
        bot: { ...baseBot, uiInterfaceLayout: "plugin:obsidian" },
      }),
    );
  });
  await flush();

  const selectedTile = Array.from(host.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Obsidian"),
  );
  await act(async () => {
    selectedTile!.click();
  });
  await flush();

  expect(installedCalls).toHaveLength(1);
  expect(dispatched[2]).toEqual({
    type: "updateBot",
    botId: "bot-1",
    patch: { uiInterfaceLayout: null },
  });
});

it("selects the Website interface for this bot", async () => {
  setRelayLink({ close: () => undefined, fetch: async () => jsonResponse({ plugins: [] }) });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(UiInterfaceSetting, { bot: baseBot })); });
  await flush();
  const tile = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Website");
  expect(tile).toBeTruthy();
  await act(async () => { tile!.click(); });
  expect(dispatched).toEqual([
    { type: "updateBot", botId: "bot-1", patch: { uiInterfaceLayout: "website" } },
    { type: "showBotInterface", botId: "bot-1", keepSettingsOpen: true },
  ]);
  await act(async () => { root.unmount(); });
});
