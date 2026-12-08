// @vitest-environment happy-dom
// A link into a Settings page whose code is still loading (Back up → Take out) lands on its row once the page arrives,
// not on the loading cards it replaced.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

const CONFIG = {
  composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 10 }, localVm: { mode: "shared", maxInstances: 1 },
  profile: { name: "Ada", email: "ada@example.com" }, features: { savedSteps: false },
  onboarding: { completedAt: "2026-01-01", version: 1, reelSeen: true, hintsSeen: [] },
  edition: { edition: "community", features: [] }, browserProfiles: [], managedPolicy: null,
  signIn: { admins: [], members: [] }, membership: { authority: "local", pairingCodes: true },
};
const ADMIN = { kind: "session", id: "s1", label: "Chrome on Mac", email: "ada@example.com", scopes: ["admin", "client"], expiresAt: 0 };

let root: Root | null = null;
const task = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 25; i++) await task(); };

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("a link to a row on a page that is still loading lands on that row when the page arrives", async () => {
  const answers: Record<string, unknown> = {
    "/api/instances": { instances: [] }, "/api/config": CONFIG, "/api/auth/session": ADMIN,
    "/api/auth/sessions": { sessions: [{ id: "s1" }], current: "s1" }, "/api/routines": { routines: [], runs: [] },
    "/api/webhooks": { webhooks: [], attempts: [] }, "/api/bots": { bots: [{ id: "chief", name: "Chief", threadId: "t1" }], groups: [] },
  };
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
    return Promise.resolve(new Response(JSON.stringify(answers[path] ?? {})));
  });
  const { StoreProvider, useStore } = await import("@/state/store");
  const { SettingsModal } = await import("../SettingsModal");
  let dispatch!: (action: never) => void;
  function Probe() {
    const store = useStore();
    dispatch = store.dispatch as never;
    return store.state.appSettingsOpen ? createElement(SettingsModal) : null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root!.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  FixtureEventSource.opened[0]?.send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
  flushSync(() => dispatch({ type: "toggleAppSettings", open: true, section: "backups" } as never));
  const lit = () => document.querySelector("[data-settings-block='take-out'][data-settings-highlight], [data-settings-block='take-out'] > [data-settings-highlight]");
  await vi.waitFor(() => expect(lit()).not.toBeNull(), { timeout: 10_000 });
  expect(document.querySelector("[data-settings-page-body='transfer']")).not.toBeNull();
});
