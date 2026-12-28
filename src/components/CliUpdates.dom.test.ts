// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { CliUpdateRow } from "../../shared/cli-update";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const calls: Array<{ path: string; method: string }> = [];
let answer: CliUpdateRow[] = [];
let admin = true;
const refreshInstances = vi.fn(async () => {});

vi.mock("@/state/store", async (actual) => ({
  ...await actual<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: { method?: string }) => {
    calls.push({ path, method: init?.method ?? "GET" });
    if (!admin) throw Object.assign(new Error("This session lacks the admin scope."), { status: 403 });
    if (init?.method === "POST") return { cli: { ...answer[0]!, state: "waiting" } };
    return { clis: answer };
  }),
}));
vi.mock("@/lib/shared-session", () => ({ readSharedSessionState: async () => ({ kind: "loopback" }) }));
vi.mock("@/state/store-select", async (actual) => ({
  ...await actual<typeof import("@/state/store-select")>(),
  useStoreActions: () => ({ refreshInstances }),
}));

const { CLI_UPDATE_POLL_MS, CLI_UPDATED_SHOWN_MS, CliUpdatesProvider, EngineUpdate } = await import("./CliUpdates");
const { EngineCard } = await import("./EngineLibrary");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

const instance: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  models: { default: "sonnet", options: [] }, snapshot: { state: "available", authenticated: true, version: "2.1.290 (Claude Code)" },
};
const row: CliUpdateRow = {
  key: "claudeAgent-abc", driverKind: "claudeAgent", name: "Claude Code", instanceIds: ["claude"],
  current: "2.1.290", latest: "2.1.300", state: "available", command: "claude update",
};

const mount = async (shown: InstanceInfo = instance) => {
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(CliUpdatesProvider, null,
      createElement(EngineCard, { instance: shown, children: createElement(EngineUpdate, { instance: shown }) })));
  });
};
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const line = () => host.querySelector<HTMLElement>("[data-cli-update]");
const status = () => host.querySelector<HTMLElement>("summary [data-cli-update-status]")?.textContent ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("en");
  calls.length = 0;
  answer = [row];
  admin = true;
  refreshInstances.mockClear();
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  vi.useRealTimers();
});

it("shows Update available on the card, and Update runs in the background until Updated to clears on its own", async () => {
  await mount();
  expect(calls).toEqual([{ path: "/api/updates/clis?fresh=1", method: "GET" }]);
  expect(status()).toBe("Update available");
  expect(line()?.dataset.state).toBe("available");
  expect(line()?.textContent).toContain("Version 2.1.300 is out. You have 2.1.290.");
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Update Claude Code to 2.1.300"]')!;
  expect(button.textContent).toBe("Update");

  await act(async () => { button.click(); });
  expect(calls.at(-1)).toEqual({ path: "/api/updates/clis/claudeAgent-abc", method: "POST" });
  expect(line()?.dataset.state).toBe("waiting");
  expect(line()?.getAttribute("role")).toBe("status");
  expect(line()?.textContent).toBe("Waiting…");
  expect(status()).toBe("Waiting…");

  answer = [{ ...row, state: "waiting", waitingFor: "Ada" }];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.textContent).toBe("Waiting for Ada to finish…");

  answer = [{ ...row, state: "updating" }];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.dataset.state).toBe("updating");
  expect(line()?.textContent).toBe("Updating Claude Code to 2.1.300…");
  expect(status()).toBe("Updating…");

  answer = [{ ...row, state: "updating" }];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.dataset.state).toBe("updating");
  expect(refreshInstances).not.toHaveBeenCalled();

  answer = [{ ...row, state: "updated", version: "2.1.300" }];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.textContent).toBe("Updated to 2.1.300");
  expect(status()).toBe("Updated to 2.1.300");
  expect(refreshInstances).toHaveBeenCalledTimes(1);
  const polls = calls.length;
  await tick(CLI_UPDATE_POLL_MS * 2);
  expect(calls.length).toBe(polls);

  await tick(CLI_UPDATED_SHOWN_MS);
  expect(line()).toBeNull();
  expect(status()).toBeNull();
});

it("turns a failed update into a line with the command to copy", async () => {
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-cli-update] button")!.click(); });
  answer = [{ ...row, state: "failed", reason: "npm ERR! permission denied" }];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.dataset.state).toBe("failed");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't update Claude Code. Run this instead:");
  expect(line()?.querySelector("code")?.textContent).toBe("claude update");
  expect(host.querySelector('[aria-label="Copy command"]')).not.toBeNull();
});

it("only shows the command for a copy it can't update itself", async () => {
  answer = [{ ...row, driverKind: "geminiAgent", name: "Gemini CLI", manual: true, command: "bun add -g @google/gemini-cli@latest" }];
  await mount();
  expect(line()?.dataset.state).toBe("manual");
  expect(line()?.textContent).toContain("Run this to update Gemini CLI:");
  expect(line()?.querySelector("code")?.textContent).toBe("bun add -g @google/gemini-cli@latest");
  expect(host.querySelector('button[aria-label^="Update "]')).toBeNull();
});

it("keeps the AI's own update notice when no app update is on offer", async () => {
  answer = [];
  await mount({ ...instance, snapshot: { ...instance.snapshot, update: { title: "Update Claude Code for smaller turns", message: "Update it.", command: "claude update" } } });
  expect(host.querySelector("[data-engine-update-notice]")?.textContent).toContain("Update Claude Code for smaller turns");
  expect(status()).toBeNull();
});

it("shows nothing on an organization's read-only AI", async () => {
  await mount({ ...instance, readOnly: true });
  expect(line()).toBeNull();
  expect(status()).toBeNull();
});

it("clears Updated to on time while another app's update keeps the rows changing", async () => {
  const gemini: CliUpdateRow = { ...row, key: "geminiAgent-x", driverKind: "geminiAgent", name: "Gemini CLI", instanceIds: ["gemini"], state: "updating" };
  answer = [{ ...row, state: "updating" }, gemini];
  await mount();
  answer = [{ ...row, state: "updated", version: "2.1.300" }, gemini];
  await tick(CLI_UPDATE_POLL_MS);
  expect(line()?.textContent).toBe("Updated to 2.1.300");
  for (let waited = 0; waited < CLI_UPDATED_SHOWN_MS; waited += CLI_UPDATE_POLL_MS) {
    answer = [{ ...row, state: "updated", version: "2.1.300" }, { ...gemini, latest: `0.0.${waited}` }];
    await tick(CLI_UPDATE_POLL_MS);
  }
  expect(line()).toBeNull();
});

// Last: a refusal is remembered for the rest of the session.
it("asks once and shows nothing for a session without the admin scope", async () => {
  admin = false;
  await mount();
  expect(calls).toEqual([{ path: "/api/updates/clis?fresh=1", method: "GET" }]);
  expect(line()).toBeNull();
  expect(status()).toBeNull();
  await act(async () => root?.unmount());
  calls.length = 0;
  await mount();
  expect(calls).toEqual([]);
});
