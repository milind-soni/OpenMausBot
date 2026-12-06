// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { initialState, type Bot } from "@/state/store";

const bot = { id: "vm-a", name: "Scout", computer: "vm" } as Bot;
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { ...initialState, bots: [bot] }, dispatch: () => {} }),
}));
vi.mock("@/components/DesktopCapabilities", () => ({ useCaptionChrome: () => ({ dragProps: {} }) }));
const { LocalVmWorkspace } = await import("./LocalVmWorkspace");

const READY = {
  mode: "per-bot", container: "running", network: "loopback", security: "hardened", persistence: "durable",
  desktopReady: true, ready: true, viewer_url: "http://127.0.0.1:6080/vnc.html#password=p",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("tells the server a person watches while the native view is open, and stops once it closes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 400, height: 300 } as DOMRect);
  const watching: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" && url.endsWith("/watching")) watching.push(`${url} ${new Headers(init.headers).get("content-type")}`);
    return new Response(JSON.stringify(url === "/api/bots/vm-a/local-computer" ? READY : {}));
  });
  const listeners = new Set<(state: DesktopWorkspaceState) => void>();
  const contexts: string[] = [];
  vi.stubGlobal("ogb", {
    desktopWorkspace: {
      open: async ({ contextId }: { contextId: string }) => { contexts.push(contextId); return { contextId, open: true, status: "ready", interactive: false }; },
      layout: async () => true,
      setInteractive: async () => true,
      close: async () => true,
      onState: (listener: (state: DesktopWorkspaceState) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(LocalVmWorkspace, { primaryBotId: "vm-a", overlayOpen: false, onClose: () => {}, onOpenComputer: () => {} })));
    await vi.waitFor(() => expect(contexts).toHaveLength(1));
    await act(async () => {});
    expect(watching).toEqual(["/api/bots/vm-a/local-computer/watching application/json"]);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(watching).toHaveLength(2);
    await act(async () => { for (const listener of listeners) listener({ contextId: contexts[0]!, open: false, status: "closed", interactive: false }); });
    await act(async () => { vi.advanceTimersByTime(90_000); });
    expect(watching).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
