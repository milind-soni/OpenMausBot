// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({ calls: [] as { path: string; body?: unknown }[], complete: null as unknown, track: vi.fn(), refreshModels: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: server.track }));
vi.mock("@/state/store-select", async (original) => ({
  ...await original<typeof import("@/state/store-select")>(),
  useStoreActions: () => ({ refreshInstances: async () => {}, refreshModels: server.refreshModels }),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: async (path: string, init?: { body?: string }) => {
    server.calls.push({ path, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    if (path.endsWith("/start")) return { auth: { phase: "waiting", flowId: "flow-1", authorizationUrl: PAGE, expiresAt: null } };
    if (path.endsWith("/complete") && server.complete) throw server.complete;
    return { ok: true };
  },
}));
import { ApiError, type InstanceInfo } from "@/state/store";
import { DeviceSignIn, deviceSignInOffered } from "./DeviceSignIn";

const PAGE = "https://app.devin.ai/auth/cli/continue?state=fixture-state&code_challenge=fixture";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLElement;
beforeEach(async () => {
  setLocale("en");
  Object.assign(server, { calls: [], complete: null });
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(DeviceSignIn, { instanceId: "devin", provider: "devin" })); });
  await act(async () => { host.querySelector("button")!.click(); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const field = () => host.querySelector<HTMLInputElement>("[data-paste-back] input");
async function paste(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

it("opens Devin's page and signs in with the code pasted back, which it hides and never keeps", async () => {
  expect(host.querySelector("a")?.getAttribute("href")).toBe(PAGE);
  expect(host.textContent).toContain("Then paste the code Devin shows you:");
  expect(field()?.type).toBe("password");
  await paste("  fixture-code  ");
  expect(server.calls.map((call) => call.path)).toEqual(["/api/instances/devin/auth/start", "/api/instances/devin/auth/complete"]);
  expect(server.calls[1]!.body).toEqual({ flowId: "flow-1", code: "fixture-code" });
  expect(host.textContent).toContain("Devin connected.");
  expect(field()).toBeNull();
  expect(server.refreshModels).toHaveBeenCalledWith("devin");
  expect(server.track.mock.calls).toEqual([["engine_signed_in", { engine: "devin", method: "code" }]]);
});

it("keeps the page open and says why when the text is no code, and ends a sign-in Devin refused", async () => {
  server.complete = new ApiError("That is not what Devin's sign-in page gave you.", 500, { reason: "wrong_code" });
  await paste("not a code");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("That is not what Devin's sign-in page gave you.");
  expect(field()?.value).toBe("");
  server.complete = new ApiError("Devin did not accept the sign-in.", 500);
  await paste("fixture-code");
  expect(field()).toBeNull();
  expect(host.textContent).toContain("Devin did not accept the sign-in.");
  expect(host.textContent).toContain("Try again");
  expect(server.track).not.toHaveBeenCalled();
});

it("is offered for Devin's pasted sign-in, not for Claude's own", () => {
  const instance = (driverKind: string, method: string) => ({ driverKind, authentication: { method } }) as InstanceInfo;
  expect(deviceSignInOffered(instance("devinAgent", "paste-code"))).toBe(true);
  expect(deviceSignInOffered(instance("claudeAgent", "paste-code"))).toBe(false);
  expect(deviceSignInOffered(instance("codex", "device-code"))).toBe(true);
});
