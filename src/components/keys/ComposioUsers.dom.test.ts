// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fx = vi.hoisted(() => ({
  config: { composio: { configured: true, mode: "self-hosted", last4: "abcd" } } as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: (...args: unknown[]) => fx.api(...args),
}));
vi.mock("@/state/store-select", async (original) => ({
  ...await original<typeof import("@/state/store-select")>(),
  useStoreSelector: <T,>(select: (state: { config: unknown }) => T) => select({ config: fx.config }),
  useStoreDispatch: () => fx.dispatch,
}));

const { ComposioUsers } = await import("./ComposioUsers");

let host: HTMLDivElement;
let root: Root;

const settle = async () => {
  for (let n = 0; n < 3; n += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
};
const render = async () => {
  flushSync(() => root.render(createElement(ComposioUsers)));
  await settle();
};
const text = () => host.textContent ?? "";

beforeEach(() => {
  setLocale("en");
  fx.api.mockReset();
  fx.dispatch.mockReset();
  fx.config = { composio: { configured: true, mode: "self-hosted", last4: "abcd" } };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const ownUser = { userId: "openmausbot_this", apps: [], accounts: 0, overCap: [], foreign: false };

describe("the Composio users row under the key", () => {
  it("offers the account's other connected apps, default first, and uses the chosen set", async () => {
    fx.api.mockResolvedValueOnce({
      available: true, current: ownUser, truncated: false,
      others: [{ userId: "default", apps: ["gmail", "slack"], accounts: 2, overCap: [] }, { userId: "pg-test-1", apps: ["notion"], accounts: 1, overCap: [] }],
    });
    await render();
    expect(fx.api).toHaveBeenCalledWith("/api/connectors/composio-users");
    const select = host.querySelector<HTMLSelectElement>("[data-composio-users-pick] select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Apps: 2 · default", "Apps: 1 · pg-test-1"]);
    expect(text()).toContain("Your Composio account already has connected apps. Use them here:");
    expect(text()).toContain("gmail, slack");

    fx.api.mockResolvedValueOnce({
      available: true, current: { userId: "default", apps: ["gmail", "slack"], accounts: 2, overCap: [], foreign: true },
      others: [{ userId: "pg-test-1", apps: ["notion"], accounts: 1, overCap: [] }], previous: "openmausbot_this", truncated: false,
    });
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-composio-users-use]")!.click());
    await settle();
    expect(fx.api).toHaveBeenLastCalledWith("/api/connectors/composio-users", { method: "POST", body: JSON.stringify({ userId: "default" }) });
    expect(host.querySelector("[data-composio-users-current]")!.textContent).toContain("Using the apps already connected in your Composio account (2)");
    expect(host.querySelector("[data-composio-users-current]")!.textContent).toContain("gmail, slack · default");
    expect(host.querySelector("[data-composio-users-back]")).not.toBeNull();
    expect(fx.dispatch).not.toHaveBeenCalled();
  });

  it("says plainly when the project has no connected apps, and points to Composio Connect", async () => {
    fx.api.mockResolvedValueOnce({ available: true, current: ownUser, others: [], truncated: false });
    await render();
    expect(host.querySelector("[data-composio-users-none]")!.textContent).toContain("No connected apps found in this Composio project");
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-composio-users-none] button")!.click());
    expect(fx.dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: true, surface: "apps" });
  });

  it("points to Composio Connect where no key is saved yet, without asking the server", async () => {
    fx.config = { composio: { configured: false, mode: "unavailable" } };
    await render();
    expect(fx.api).not.toHaveBeenCalled();
    expect(host.querySelector("[data-composio-users-connect]")!.textContent).toContain("Sign in with Composio Connect under Apps");
  });

  it("does not call a project empty when Composio left some connections unnamed", async () => {
    fx.api.mockResolvedValueOnce({ available: true, current: ownUser, others: [], truncated: false, unattributed: true });
    await render();
    expect(host.querySelector("[data-composio-users-none]")).toBeNull();
    expect(text()).toContain("Composio did not say whose some connections are");
  });

  it("says when an app has more accounts than can be used", async () => {
    fx.api.mockResolvedValueOnce({ available: true, current: { userId: "default", apps: ["gmail"], accounts: 12, overCap: ["gmail"], foreign: true }, others: [], truncated: false });
    await render();
    expect(host.querySelector("[data-composio-users-cap]")!.textContent).toBe("gmail: more than 10 accounts each. Only 10 per app can be used here.");
  });

  it("shows nothing with the managed service, on a shared server, or for someone the route refuses", async () => {
    fx.config = { composio: { configured: true, mode: "managed" } };
    await render();
    expect(fx.api).not.toHaveBeenCalled();
    expect(host.innerHTML).toBe("");

    fx.config = { composio: { configured: true, mode: "self-hosted", last4: "wxyz" } };
    fx.api.mockRejectedValueOnce(new Error("forbidden"));
    await render();
    expect(host.innerHTML).toBe("");
  });
});
