// @vitest-environment happy-dom
// "Connect with Hindsight" beside the Hindsight key field: what it asks the server, what it shows while waiting, and that the
// key it takes is handed to the caller to save. The server and the browser are stand-ins: nothing here opens a page or reaches Hindsight.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const CONNECT_URL = "https://ui.hindsight.ai/connect/desktop?port=5000&state=abc&source=mausbot&host=mymac";
let serverState: { state: string; reason?: string } = { state: "idle" };
const api = vi.fn(async (path: string, _init?: { method?: string }): Promise<unknown> => {
  if (path.endsWith("/start")) { serverState = { state: "waiting" }; return { url: CONNECT_URL }; }
  if (path.endsWith("/status")) return serverState;
  if (path.endsWith("/claim")) return { key: "hsk_claimed_0123456789abcdef" };
  return { ok: true };
});
vi.mock("@/state/api", () => ({ api }));
const openExternalLink = vi.fn(async (_url: string) => {});
vi.mock("@/lib/app-links", () => ({ openExternalLink }));
const { HindsightConnect } = await import("./HindsightConnect");
const { hindsightConnectShown, isHindsightConnectUrl } = await import("@/lib/hindsight-connect");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

beforeEach(() => { setLocale("en"); vi.clearAllMocks(); vi.useFakeTimers(); serverState = { state: "idle" }; host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); vi.useRealTimers(); });

async function show(onKey: (key: string) => Promise<void> = async () => {}) {
  root ??= createRoot(host);
  await act(async () => { root!.render(createElement(HindsightConnect, { onKey })); });
}
const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); for (let turn = 0; turn < 10; turn++) await Promise.resolve(); }); };
const click = async (element: Element | null) => { expect(element).toBeTruthy(); await act(async () => { (element as HTMLElement).click(); await vi.advanceTimersByTimeAsync(0); }); };
const text = () => host.textContent ?? "";
const phase = () => host.querySelector("[data-hindsight-connect-state]")?.getAttribute("data-hindsight-connect-state");

it("shows the button, and a click opens Hindsight's connect page and waits", async () => {
  await show();
  const button = host.querySelector("[data-hindsight-connect]")!;
  expect(button.textContent).toBe("Connect with Hindsight");
  await click(button);
  expect(api).toHaveBeenCalledWith("/api/hindsight/connect/start", { method: "POST" });
  expect(openExternalLink).toHaveBeenCalledWith(CONNECT_URL);
  expect(phase()).toBe("waiting");
  expect(text()).toContain("Finish connecting in your browser");
  expect(host.querySelector("[data-hindsight-connect]")).toBeNull();
});

it("takes the checked key once the server has it and hands it to be saved", async () => {
  const onKey = vi.fn(async (_key: string) => {});
  await show(onKey);
  await click(host.querySelector("[data-hindsight-connect]"));
  await settle(1_000);
  expect(onKey).not.toHaveBeenCalled();
  serverState = { state: "ready" };
  await settle(1_000);
  expect(api).toHaveBeenCalledWith("/api/hindsight/connect/claim", { method: "POST" });
  expect(onKey).toHaveBeenCalledExactlyOnceWith("hsk_claimed_0123456789abcdef");
  expect(phase()).toBe("idle");
  await settle(3_000);
  expect(api.mock.calls.filter(([path]) => path.endsWith("/claim"))).toHaveLength(1);
});

it("says why when Hindsight did not accept the key, and offers the button again", async () => {
  await show();
  await click(host.querySelector("[data-hindsight-connect]"));
  serverState = { state: "failed", reason: "rejected" };
  await settle(1_000);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Hindsight didn't accept the key it sent. Try again, or paste a key.");
  expect(host.querySelector("[data-hindsight-connect]")).toBeTruthy();
});

it("says so when the key could not be saved", async () => {
  await show(async () => { throw new Error("nope"); });
  await click(host.querySelector("[data-hindsight-connect]"));
  serverState = { state: "ready" };
  await settle(1_000);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Connecting with Hindsight didn't finish. Try again, or paste a key.");
});

it("Cancel stops the attempt on the server and goes back to the button", async () => {
  await show();
  await click(host.querySelector("[data-hindsight-connect]"));
  await click(host.querySelector("[data-hindsight-connect-cancel]"));
  expect(api).toHaveBeenCalledWith("/api/hindsight/connect/cancel", { method: "POST" });
  expect(phase()).toBe("idle");
});

it("Open the page again opens the connect page again", async () => {
  await show();
  await click(host.querySelector("[data-hindsight-connect]"));
  await click(host.querySelector("[data-hindsight-connect-again]"));
  expect(openExternalLink).toHaveBeenCalledTimes(2);
});

it("picks up an attempt the server is already waiting on", async () => {
  serverState = { state: "waiting" };
  await show();
  await settle(0);
  expect(phase()).toBe("waiting");
});

it("opens nothing but Hindsight Cloud's own connect page, whatever the server answers", async () => {
  await show();
  api.mockResolvedValueOnce({ url: "https://ui.hindsight.ai.evil.example/connect/desktop?port=1" });
  await click(host.querySelector("[data-hindsight-connect]"));
  expect(openExternalLink).not.toHaveBeenCalled();
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn't open the Hindsight page in your browser. Try again, or paste a key.");
  for (const bad of ["https://ui.hindsight.ai/other", "http://ui.hindsight.ai/connect/desktop", "https://user@ui.hindsight.ai/connect/desktop", "javascript:alert(1)", "https://ui.hindsight.ai:444/connect/desktop", 7, null]) {
    expect(isHindsightConnectUrl(bad), String(bad)).toBe(false);
  }
  expect(isHindsightConnectUrl(CONNECT_URL)).toBe(true);
});

it("is offered only where the server offers it and the page is on this computer", () => {
  const offered = { hindsight: { configured: false, enabled: true, connect: true as const } };
  expect(hindsightConnectShown(offered, { hostname: "127.0.0.1" })).toBe(true);
  expect(hindsightConnectShown(offered, { hostname: "localhost" })).toBe(true);
  expect(hindsightConnectShown(offered, { hostname: "my-server.example.com" })).toBe(false);
  expect(hindsightConnectShown({ hindsight: { configured: false, enabled: true } }, { hostname: "127.0.0.1" })).toBe(false);
  expect(hindsightConnectShown(null, { hostname: "127.0.0.1" })).toBe(false);
});

it("takes the key of an attempt approved while Settings was closed", async () => {
  serverState = { state: "ready" };
  const onKey = vi.fn(async (_key: string) => {});
  await show(onKey);
  await settle(2_000);
  expect(onKey).toHaveBeenCalledExactlyOnceWith("hsk_claimed_0123456789abcdef");
  expect(phase()).toBe("idle");
});

it("ignores a status reply that arrives after Cancel", async () => {
  const onKey = vi.fn(async (_key: string) => {});
  await show(onKey);
  await click(host.querySelector("[data-hindsight-connect]"));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  api.mockImplementationOnce(async (path: string) => { await held; return path.endsWith("/status") ? { state: "ready" } : {}; });
  await settle(1_000);
  await click(host.querySelector("[data-hindsight-connect-cancel]"));
  release();
  await settle(2_000);
  expect(api.mock.calls.filter(([path]) => path.endsWith("/claim"))).toHaveLength(0);
  expect(onKey).not.toHaveBeenCalled();
  expect(phase()).toBe("idle");
});
