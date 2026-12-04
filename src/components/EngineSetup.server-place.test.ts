// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotEditorStore, type InstanceInfo, type useStore } from "@/state/store";
import { ClaudeSignIn } from "./ClaudeSignIn";
import { EngineSetup } from "./EngineSetup";

const NOT_INSTALLED = "The Google Antigravity CLI is not installed yet. Install it here.";
const antigravity = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Google Gemini (Antigravity)",
  models: { default: "gemini", options: [] }, snapshot,
  install: { managed: { label: "Install official Antigravity", downloadBytes: 1024, sizeUnknown: true } },
  authentication: { method: "callback-url", signOut: true },
});

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  models: { default: "claude-sonnet-5", options: [] }, snapshot: { state: "available", authenticated: false },
};
/** The page's two steps: its first button starts the sign-in. */
const startClaude = async () => {
  await vi.waitFor(() => expect(host.querySelector("[data-claude-open]")).not.toBeNull());
  (host.querySelector("[data-claude-open]") as HTMLButtonElement).click();
};

let host: HTMLDivElement;
let root: Root;
const server = { local: false, name: "croissant.home.arpa", origin: "http://croissant.home.arpa:3001" };

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function json(body: object) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function render(element: ReturnType<typeof createElement>, { place = server as object | null, fetched = vi.fn(async () => json({})), claudeSignIn = undefined as "terminal" | "in-app" | undefined } = {}) {
  const openExternal = vi.fn(async () => {});
  const opened = vi.fn(() => null);
  vi.stubGlobal("open", opened);
  // A server's page gets no bridge to this computer's browser.
  const remote = place !== null && (place as { local?: boolean }).local === false;
  vi.stubGlobal("ogb", { platform: "darwin", ...(remote ? {} : { openExternal }), ...(place ? { workspaces: { state: async () => place } } : {}) });
  vi.stubGlobal("fetch", fetched);
  const store = { state: { config: {}, ...(claudeSignIn ? { claudeSignIn } : {}) }, dispatch: vi.fn(), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) } as unknown as ReturnType<typeof useStore>;
  flushSync(() => root.render(createElement(BotEditorStore, { value: store, children: element })));
  return { openExternal, opened, fetched };
}

it("shows one calm step while Antigravity is not installed: no red repeat of the card's own sentence", () => {
  render(createElement(EngineSetup, { instance: antigravity({ state: "unavailable", reason: NOT_INSTALLED, missing: true }) }), { place: null });
  expect(host.textContent).toContain("Install Google Antigravity CLI");
  expect(host.textContent).not.toContain(NOT_INSTALLED);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("shows only the progress while an install runs, with how much has come down", async () => {
  const fetched = vi.fn(async () => json({ installing: true, step: { phase: "downloading", bytes: 52_000_000, total: 104_000_000 } }));
  render(createElement(EngineSetup, { instance: antigravity({ state: "unavailable", reason: NOT_INSTALLED, missing: true, installing: true }) }), { place: null, fetched });
  await vi.waitFor(() => expect(host.textContent).toContain("Downloading… 52 of 104 MB"));
  expect(host.textContent).not.toContain(NOT_INSTALLED);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("names an old Antigravity CLI the person installed, and what to do, in quiet words", () => {
  render(createElement(EngineSetup, { instance: antigravity({ state: "unavailable", reason: "old", missing: true, oldCli: { path: "/opt/homebrew/bin/agy", version: "1.2.14" } }) }), { place: null });
  expect(host.querySelector("[data-antigravity-old-cli]")?.textContent).toBe("The Antigravity CLI at /opt/homebrew/bin/agy is 1.2.14, and 1.5.1 or later is needed. Install MausBot's copy here, or update yours.");
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("still shows a failed install as the error it is", () => {
  render(createElement(EngineSetup, { instance: antigravity({ state: "unavailable", reason: "Could not reach Google's download server." }) }), { place: null });
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Could not reach Google's download server.");
});

it("says on a server's page that the sign-in opens in this browser and is kept on the server, and opens nothing by itself", async () => {
  const fetched = vi.fn(async () => json({ auth: { phase: "waiting", flowId: "flow-1", authorizationUrl: "https://claude.ai/oauth/authorize?code=true&state=s", expiresAt: null } }));
  const { opened } = render(createElement(ClaudeSignIn, { instance: claude }), { fetched });
  await startClaude();
  await vi.waitFor(() => expect(host.querySelector("[data-claude-sign-in] input")).not.toBeNull());
  await vi.waitFor(() => expect(host.querySelector("[data-sign-in-place]")).not.toBeNull());
  expect(host.querySelector("[data-sign-in-place]")?.textContent).toBe("You'll sign in in this browser. The sign-in is saved on croissant.home.arpa.");
  expect(host.textContent).toContain("Paste the code Claude shows");
  expect(host.querySelector("[data-copy-sign-in-link]")).not.toBeNull();
  expect(opened).not.toHaveBeenCalled();
});

it("never offers this computer's terminal on a server's page, even where the server would", async () => {
  render(createElement(ClaudeSignIn, { instance: claude }), { claudeSignIn: "terminal" });
  await vi.waitFor(() => expect(host.querySelector("[data-claude-sign-in]")?.getAttribute("data-claude-sign-in")).toBe("in-app"));
  expect(host.querySelector("[data-claude-terminal]")).toBeNull();
  expect(host.textContent).not.toContain("Sign in with Terminal");
  await vi.waitFor(() => expect(host.querySelector("[data-sign-in-place]")).not.toBeNull());
});

it("offers the terminal on this computer's own page when the server says so", async () => {
  render(createElement(ClaudeSignIn, { instance: claude }), { place: { local: true, name: "This computer" }, claudeSignIn: "terminal" });
  await vi.waitFor(() => expect(host.querySelector("[data-claude-terminal]")).not.toBeNull());
  expect(host.querySelector("[data-sign-in-place]")).toBeNull();
});

it("keeps this computer's own sign-in as it was: no place line, and the page opens", async () => {
  const fetched = vi.fn(async () => json({ auth: { phase: "waiting", flowId: "flow-1", authorizationUrl: "https://claude.ai/oauth/authorize?code=true&state=s", expiresAt: null } }));
  const { openExternal } = render(createElement(ClaudeSignIn, { instance: claude }), { place: { local: true, name: "This computer" }, fetched });
  await startClaude();
  await vi.waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
  expect(host.querySelector("[data-sign-in-place]")).toBeNull();
  expect(host.querySelector("[data-copy-sign-in-link]")).toBeNull();
});

it("tells a server's page, before Google's sign-in starts, where it is kept and what to paste back from the CLI's page", async () => {
  render(createElement(EngineSetup, { instance: antigravity({ state: "available", authenticated: false, nativeCli: true, version: "1.5.20" }) }));
  await vi.waitFor(() => expect(host.querySelector("[data-sign-in-place]")?.textContent).toBe("You'll sign in in this browser. The sign-in is saved on croissant.home.arpa."));
  expect(host.textContent).toContain("Then paste the code it shows");
  expect(host.textContent).not.toContain("won’t load");
});

it("offers Google's link to open or copy on a server's page once the sign-in has one, with when it expires", async () => {
  const fetched = vi.fn(async () => json({ auth: { phase: "waiting", flowId: "flow-1", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=s", kind: "pasted-code", expiresAt: new Date(Date.now() + 600_000).toISOString() } }));
  const { opened } = render(createElement(EngineSetup, { instance: antigravity({ state: "available", authenticated: false, nativeCli: true, version: "1.5.20" }) }), { fetched });
  await vi.waitFor(() => expect(host.querySelector("[data-sign-in-place]")).not.toBeNull());
  [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Sign in with Google"))!.click();
  await vi.waitFor(() => expect(host.querySelector("[data-code-paste]")).not.toBeNull());
  expect(opened).not.toHaveBeenCalled();
  expect(host.querySelector("[data-copy-sign-in-link]")).not.toBeNull();
  expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes("Open Google sign-in"))).toBe(true);
  expect(host.textContent).toMatch(/Sign-in expires at /u);
});
