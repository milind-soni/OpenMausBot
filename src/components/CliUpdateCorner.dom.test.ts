// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { CliUpdateRow } from "../../shared/cli-update";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const calls: Array<{ path: string; method: string }> = [];
let answer: CliUpdateRow[] = [];
let instances: Array<Pick<InstanceInfo, "instanceId" | "readOnly">> = [];

vi.mock("@/lib/shared-session", () => ({ readSharedSessionState: async () => ({ kind: "loopback" }) }));
vi.mock("@/state/store", async (actual) => ({
  ...await actual<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: { method?: string }) => {
    calls.push({ path, method: init?.method ?? "GET" });
    if (init?.method === "POST") return { cli: { ...answer.find((one) => path.endsWith(one.key))!, state: "updating" } };
    return { clis: answer };
  }),
}));
vi.mock("@/state/store-select", async (actual) => ({
  ...await actual<typeof import("@/state/store-select")>(),
  useStoreActions: () => ({ refreshInstances: async () => {} }),
  useStoreSelector: (select: (state: { instances: typeof instances }) => unknown) => select({ instances }),
}));

const { CLI_UPDATE_REREAD_MS, CliUpdateCorner, CliUpdatesProvider, useCliUpdate } = await import("./CliUpdates");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

const row: CliUpdateRow = {
  key: "claudeAgent-abc", driverKind: "claudeAgent", name: "Claude Code", instanceIds: ["claude"],
  current: "2.1.290", latest: "2.1.300", state: "available", command: "claude update",
};
const codex: CliUpdateRow = {
  key: "codex-def", driverKind: "codex", name: "Codex", instanceIds: ["codex"],
  current: "0.160.0", latest: "0.167.0", state: "available", command: "codex update",
};

const mount = async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(CliUpdateCorner)); });
};
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const card = () => host.querySelector<HTMLElement>('[data-notice="cli-update"]');
const title = () => card()?.querySelector("h2")?.textContent ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("en");
  localStorage.clear();
  calls.length = 0;
  answer = [row];
  instances = [{ instanceId: "claude" }, { instanceId: "codex" }];
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  vi.useRealTimers();
});

it("offers a new Claude Code release in the top corner, and Update starts it there", async () => {
  await mount();
  expect(card()?.className).toContain("end-4");
  expect(title()).toBe("Update Claude Code");
  expect(card()?.textContent).toContain("Version 2.1.300 is out. You have 2.1.290.");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Update Claude Code to 2.1.300"]')!.click(); });
  expect(calls.at(-1)).toEqual({ path: "/api/updates/clis/claudeAgent-abc", method: "POST" });
  expect(card()?.querySelector("[data-cli-update]")?.getAttribute("data-state")).toBe("updating");
});

it("Not now hides that release until the hourly read finds a newer one", async () => {
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Not now"]')!.click(); });
  expect(card()).toBeNull();

  await tick(CLI_UPDATE_REREAD_MS);
  expect(calls.at(-1)).toEqual({ path: "/api/updates/clis", method: "GET" });
  expect(card()).toBeNull();

  answer = [{ ...row, latest: "2.1.310" }];
  await tick(CLI_UPDATE_REREAD_MS);
  expect(card()?.textContent).toContain("Version 2.1.310 is out.");
});

it("offers Codex the same way, one app at a time, and Not now moves on to the next app", async () => {
  answer = [row, codex];
  await mount();
  expect(title()).toBe("Update Claude Code");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Not now"]')!.click(); });
  expect(title()).toBe("Update Codex");
  expect(card()?.textContent).toContain("Version 0.167.0 is out. You have 0.160.0.");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Update Codex to 0.167.0"]')!.click(); });
  expect(calls.at(-1)).toEqual({ path: "/api/updates/clis/codex-def", method: "POST" });
});

it("stays away for an app only an organization's read-only AI runs", async () => {
  answer = [codex];
  instances = [{ instanceId: "codex", readOnly: true }];
  await mount();
  expect(card()).toBeNull();
});

it("shares a single read and the in-flight update with Settings", async () => {
  function Settings() {
    const update = useCliUpdate({ instanceId: "claude" });
    return createElement("output", null, update?.row.state);
  }
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(CliUpdatesProvider, { children: [
      createElement(CliUpdateCorner, { key: "corner" }),
      createElement(CliUpdatesProvider, { key: "settings", children: createElement(Settings) }),
    ] }));
  });
  expect(calls.filter(call => call.method === "GET")).toHaveLength(1);
  expect(host.querySelector("output")?.textContent).toBe("available");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Update Claude Code to 2.1.300"]')!.click(); });
  expect(host.querySelector("output")?.textContent).toBe("updating");
});
