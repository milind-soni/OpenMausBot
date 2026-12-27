// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { storageReport } from "@/lib/storage-report-fixture";
import { forgetStorageReport, STORAGE_PATH } from "@/lib/use-storage-report";
import { setAdvancedMode } from "@/lib/interface-mode";
import { setLocale } from "@/lib/i18n";
import { rememberLimits, type EngineLimit } from "@/lib/limit-resets";
import { SYSTEM_RESOURCES_PATH, type SystemResources } from "@/lib/system-resources";
import { RailUsage } from "./RailUsage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
setLocale("en");
type Root = ReturnType<typeof createRoot>;
const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  localStorage.removeItem("rail.computer.pinned");
  forgetStorageReport();
  vi.unstubAllGlobals();
});

const GB = 1024 ** 3, HOUR = 3_600_000;
const NOW = Date.now();
const usage = (name: "5-hour" | "weekly", usedPercent: number, resetsAt: number, meter?: string): NonNullable<EngineLimit["windows"]>[number] =>
  ({ window: name, usedPercent, resetsAt, ...(meter ? { meter } : {}) });
const claude: EngineLimit = { engine: "claude", name: "Claude", driver: "claude", window: "weekly", usedPercent: 41, resetsAt: NOW + 60 * HOUR, blocked: false,
  windows: [usage("5-hour", 8, NOW + 2 * HOUR), usage("weekly", 41, NOW + 60 * HOUR)] };
const antigravity: EngineLimit = { engine: "antigravity", name: "Antigravity", driver: "antigravity", window: "weekly", usedPercent: 62, resetsAt: NOW + 53 * HOUR, blocked: false, meter: "Claude and GPT models",
  windows: [usage("5-hour", 0, NOW + HOUR, "Gemini Models"), usage("weekly", 1, NOW + 116 * HOUR, "Gemini Models"),
    usage("5-hour", 0, NOW + HOUR, "Claude and GPT models"), usage("weekly", 62, NOW + 53 * HOUR, "Claude and GPT models")] };
const codex: EngineLimit = { engine: "codex", name: "Codex", driver: "codex", window: "5-hour", usedPercent: 100, resetsAt: NOW + HOUR, blocked: true, held: true,
  windows: [usage("5-hour", 100, NOW + HOUR), usage("weekly", 12, NOW + 70 * HOUR)] };
const local: EngineLimit = { engine: "local", name: "Local models", driver: "opencode", window: null, usedPercent: null, resetsAt: null, blocked: false, windows: [] };
const reading: SystemResources = { memory: { totalBytes: 48 * GB, freeBytes: 4.4 * GB }, cpu: { cores: 18, usedPercent: 5 }, disk: { totalBytes: 994.6 * GB, freeBytes: 12.9 * GB }, at: NOW };

const kinds = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-rail-usage]")].map((ring) => ring.dataset.railUsage);

async function draw(thisComputer: boolean, limits: EngineLimit[] = [local, claude, antigravity, codex], withStorage = false, advanced = true) {
  setAdvancedMode(advanced);
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    asked.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/instances") return Response.json({ instances: [
      { instanceId: "claude", snapshot: { authenticated: true, account: { email: "other@example.com" } } },
      { instanceId: "antigravity", snapshot: { authenticated: true, account: { email: "sam@example.com" } } },
    ] });
    if (url.pathname === STORAGE_PATH) return Response.json({ storage: withStorage ? storageReport() : null });
    if (url.pathname === SYSTEM_RESOURCES_PATH) return Response.json(reading);
    if (url.pathname === "/api/limit-resets/release") {
      const { engine } = JSON.parse(String(init?.body));
      limits = limits.map((limit) => limit.engine === engine ? { ...limit, blocked: false, held: false } : limit);
    }
    if (url.pathname.startsWith("/api/limit-resets")) return Response.json({ workspaceRun: "first", checkedAt: NOW, engines: limits });
    return Response.json({});
  }));
  await act(async () => { rememberLimits({ checkedAt: NOW, engines: limits }); });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host), onMenu = vi.fn();
  roots.push(root);
  const show = async (computerId: string | null) => {
    await act(async () => { root.render(createElement(RailUsage, { computerId, onMenu })); });
  };
  await show(thisComputer ? "local" : null);
  const press = async (selector: string) => { await act(async () => { host.querySelector<HTMLButtonElement>(selector)!.click(); }); };
  return { host, root, onMenu, asked, press, show, askedLimits: () => asked.filter((line) => line.includes("/api/limit-resets")) };
}

it("draws a computer ring for the busiest resource and rings for each AI with a reported allowance", async () => {
  const { host } = await draw(true);
  expect(kinds(host), "in the report's order; an AI that reports no usage has none").toEqual(["computer", "claude", "antigravity", "codex"]);
  const dial = (kind: string) => host.querySelector(`[data-rail-usage="${kind}"] [data-usage-dial]`)!.getAttribute("data-usage-dial");
  expect(dial("claude"), "quiet while there is room").toBe("ok");
  expect(dial("codex"), "at its limit").toBe("full");
  expect(dial("computer"), "its disk is at least 90%").toBe("full");
  expect(host.querySelector<HTMLButtonElement>('[data-rail-usage="claude"] button')!.getAttribute("aria-label")).toMatch(/^Claude: 41% used, resets /);
  expect(host.querySelector<HTMLButtonElement>('[data-rail-usage="computer"] button')!.getAttribute("aria-label")).toBe("This computer, Memory 90% used, CPU 5% used, Disk 98% used");
  expect(host.querySelector('[data-rail-usage="claude"] button')!.getAttribute("title")).toBe(host.querySelector('[data-rail-usage="claude"] button')!.getAttribute("aria-label"));
});

it("a press opens the AI's rows beside the rail, grouped by the allowance each window measures, and Escape closes them", async () => {
  const { host, onMenu, press } = await draw(true);
  await press('[data-rail-usage="antigravity"] button');
  expect(onMenu).toHaveBeenLastCalledWith(true);
  const sheet = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Antigravity usage"]');
  expect(sheet).not.toBeNull();
  expect([...sheet!.querySelectorAll("[data-rail-usage-meter]")].map((group) => group.getAttribute("data-rail-usage-meter"))).toEqual(["Gemini Models", "Claude and GPT models"]);
  expect(sheet!.querySelector("[data-rail-usage-meter='Gemini Models']")!.textContent).toContain("5-hour100% left");
  expect(sheet!.querySelector("[data-rail-usage-meter='Gemini Models']")!.textContent).toContain("Weekly99% left");
  expect(sheet!.querySelector("[data-rail-usage-meter='Claude and GPT models']")!.textContent).toContain("Weekly38% left");
  expect(host.querySelector('[data-rail-usage="antigravity"] button')!.getAttribute("aria-expanded")).toBe("true");

  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector("[role='dialog']")).toBeNull();
  expect(onMenu).toHaveBeenLastCalledWith(false);
  expect(host.querySelector('[data-rail-usage="antigravity"] button')!.getAttribute("aria-expanded")).toBe("false");
});

it("a press outside the rows closes them, and a press on another ring opens that one's", async () => {
  const { host, press } = await draw(true);
  await press('[data-rail-usage="claude"] button');
  expect(host.querySelectorAll("[role='dialog']")).toHaveLength(1);
  await press('[data-rail-usage="codex"] button');
  expect(host.querySelectorAll("[role='dialog']")).toHaveLength(1);
  expect(host.querySelector("[role='dialog']")!.getAttribute("aria-label")).toBe("Codex usage");
  await act(async () => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
  expect(host.querySelector("[role='dialog']")).toBeNull();
});

it("at the limit the rows say how it clears, Check again asks the server afresh, and Try again now ends the hold", async () => {
  const { host, press, askedLimits } = await draw(true);
  await press('[data-rail-usage="codex"] button');
  const sheet = host.querySelector<HTMLElement>("[role='dialog']")!;
  expect(sheet.textContent).toContain("At its limit");
  expect(sheet.textContent).toContain("Clears by itself once Codex replies again.");
  await press("[data-rail-usage-check]");
  expect(askedLimits(), "the poll on mounting, then the person's own fresh check").toEqual(["GET /api/limit-resets?rail=1", "GET /api/limit-resets?rail=1&refresh=1&run=first"]);
  await press("[data-rail-usage-release]");
  const retry = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/release"));
  expect(JSON.parse(String(retry?.[1]?.body))).toEqual({ engine: "codex", workspaceRun: "first" });
  expect(kinds(host)).toEqual(["computer", "claude", "antigravity", "codex"]);
  expect(sheet.querySelector("[data-rail-usage-release]")).toBeNull();
  expect(askedLimits()).toEqual(["GET /api/limit-resets?rail=1", "GET /api/limit-resets?rail=1&refresh=1&run=first", "POST /api/limit-resets/release?rail=1"]);
});

it("the computer's rows say what is used of its memory, its cores and its disk", async () => {
  const { host, press } = await draw(true);
  await press('[data-rail-usage="computer"] button');
  const sheet = host.querySelector<HTMLElement>("[role='dialog'][aria-label='This computer']")!;
  expect([...sheet.querySelectorAll("[data-rail-usage-resource]")].map((row) => [row.getAttribute("data-rail-usage-resource"), row.querySelector("[data-rail-usage-percent]")?.getAttribute("data-rail-usage-percent") ?? null]))
    .toEqual([["memory", "full"], ["cpu", "ok"], ["disk", "full"]]);
  const words = [...sheet.querySelectorAll("[data-rail-usage-resource]")].map((row) => row.textContent);
  expect(words[0]).toContain("Memory90% used43.6 GB of 48.0 GB");
  expect(words[1]).toContain("CPU5% used18 cores");
  expect(words[2]).toContain("Disk98% used981.7 GB of 994.6 GB · 12.9 GB free");
});

it("another place on screen: no ring, and nothing read", async () => {
  const { host, asked } = await draw(false);
  expect(host.querySelector("[data-rail-usage-rings]")).toBeNull();
  expect(asked).toEqual([]);
});

it("past four AIs the fullest four keep the rings, fullest first", async () => {
  const engine = (id: string, usedPercent: number): EngineLimit => ({ ...claude, engine: id, name: id.toUpperCase(), usedPercent, windows: [usage("weekly", usedPercent, NOW + 60 * HOUR)] });
  const { host } = await draw(true, [engine("a", 10), engine("b", 95), engine("c", 20), engine("d", 30), engine("e", 40)]);
  expect(kinds(host)).toEqual(["computer", "b", "e", "d", "c"]);
});

it("matches the fill to the allowance left and reveals only the requested account on a press", async () => {
  const { host, asked, press } = await draw(true);
  await press('[data-rail-usage="antigravity"] button');
  const tracks = host.querySelectorAll<HTMLElement>("[data-rail-usage-track]");
  expect([...tracks].map((track) => track.style.width)).toEqual(["100%", "99%", "100%", "38%"]);
  expect(host.querySelectorAll('[data-rail-usage="antigravity"] [data-usage-dial]')).toHaveLength(2);
  expect(asked.some((path) => path.startsWith("GET /api/instances"))).toBe(false);
  await press('[aria-label="Show account email"]');
  expect(asked).toContain("GET /api/instances?rail=1&run=first");
  expect(host.textContent).toContain("sam@example.com");
  expect(host.textContent).not.toContain("other@example.com");
  await press('[aria-label="Hide account email"]');
  expect(host.textContent).not.toContain("@example.com");
});

it("keeps the computer pin and uses the rail bridge to open Storage and Usage", async () => {
  const send = vi.fn(async () => {});
  vi.stubGlobal("ogb", { rail: { act: send } });
  const { host, press, asked } = await draw(true, [claude], true);
  await press('[data-rail-usage="computer"] button');
  await act(async () => { await vi.waitFor(() => expect(asked).toContain(`GET ${STORAGE_PATH}`)); });
  await press('[role="switch"]');
  expect(localStorage.getItem("rail.computer.pinned")).toBe("yes");
  await press('[aria-label="Storage"]');
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(send).toHaveBeenLastCalledWith("storage");
  await press('[data-rail-usage="claude"] button');
  await press('[aria-label="Usage"]');
  expect(send).toHaveBeenLastCalledWith("usage");
});

it("releases the expanded window when the open engine disappears", async () => {
  const { host, onMenu, press } = await draw(true);
  await press('[data-rail-usage="claude"] button');
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaceRun: "first", checkedAt: NOW, engines: [codex] }));
  await press("[data-rail-usage-refresh]");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(onMenu).toHaveBeenLastCalledWith(false);
});

it("leaves the disk reading visible without a shortcut when Storage has no report", async () => {
  const { host, press, asked } = await draw(true);
  await press('[data-rail-usage="computer"] button');
  await act(async () => { await vi.waitFor(() => expect(asked).toContain(`GET ${STORAGE_PATH}`)); });
  expect(host.querySelector('[data-rail-usage-resource="disk"]')?.textContent).toContain("98% used");
  expect(host.querySelector('[aria-label="Storage"]')).toBeNull();
});

it("wraps focus inside the usage dialog in both directions and gives it back on Escape", async () => {
  const { host, press } = await draw(true);
  const trigger = '[data-rail-usage="claude"] button';
  await press(trigger);
  const sheet = host.querySelector<HTMLElement>('[role="dialog"]')!;
  const buttons = sheet.querySelectorAll("button");
  const key = async (key: string, shiftKey = false) => {
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })); });
  };
  expect(document.activeElement).toBe(sheet);
  await key("Tab", true);
  expect(document.activeElement).toBe(buttons[buttons.length - 1]);
  await key("Tab");
  expect(document.activeElement).toBe(buttons[0]);
  await key("Tab", true);
  expect(document.activeElement).toBe(buttons[buttons.length - 1]);
  await key("Escape");
  expect(document.activeElement).toBe(host.querySelector(trigger));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("moves focus back inside the dialog when a busy button loses focus", async () => {
  const { host, press } = await draw(true);
  await press('[data-rail-usage="claude"] button');
  const refresh = host.querySelector<HTMLButtonElement>("[data-rail-usage-refresh]")!;
  refresh.focus();
  refresh.disabled = true;
  refresh.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  expect(document.activeElement).toBe(host.querySelector('[role="dialog"]'));
});

it("keeps the retry available after a failed release and clears the error on success", async () => {
  const { host, press } = await draw(true);
  await press('[data-rail-usage="codex"] button');
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "failed" }, { status: 400 }));
  await press("[data-rail-usage-release]");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't retry Codex");
  expect(host.querySelector<HTMLButtonElement>("[data-rail-usage-release]")?.disabled).toBe(false);
  await press("[data-rail-usage-release]");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("[data-rail-usage-release]")).toBeNull();
  expect(kinds(host)).toEqual(["computer", "claude", "antigravity", "codex"]);
});

it("keeps the computer gauge in Simple mode without reading provider limits and closes details on a mode change", async () => {
  const { host, onMenu, press, askedLimits } = await draw(true, [codex], false, false);
  expect(kinds(host)).toEqual(["computer"]);
  expect(askedLimits()).toEqual([]);
  await act(async () => { setAdvancedMode(true); });
  await press('[data-rail-usage="codex"] button');
  expect(host.querySelector("[data-rail-usage-release]")).not.toBeNull();
  await act(async () => { setAdvancedMode(false); });
  expect(onMenu).toHaveBeenLastCalledWith(false);
  expect(kinds(host)).toEqual(["computer"]);
  expect(host.querySelector("[role=dialog]")).toBeNull();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(askedLimits()).toHaveLength(1);
});

it("discards cached limits after navigating away and back even when the new server is offline", async () => {
  const { show, host, press } = await draw(true, [codex]);
  await press('[data-rail-usage="codex"] button');
  await show(null);
  vi.mocked(fetch).mockRejectedValue(new Error("offline"));
  await show("local");
  expect(kinds(host)).toEqual([]);
  expect(host.querySelector("[data-rail-usage-release]")).toBeNull();
});

it("ignores a late refresh across a direct local profile switch and binds retries to the new report", async () => {
  const { show, host, press } = await draw(true, [codex]);
  await press('[data-rail-usage="codex"] button');
  let finish!: (value: Response) => void;
  const late = new Promise<Response>((resolve) => { finish = resolve; });
  vi.mocked(fetch).mockImplementationOnce(() => late);
  await press("[data-rail-usage-refresh]");
  const next = { workspaceRun: "second", checkedAt: NOW, engines: [{ ...codex, name: "Second" }] };
  vi.mocked(fetch).mockImplementation(async (url) => Response.json(String(url).includes("limit-resets") ? next : reading));
  await show("profile:two");
  await act(async () => { finish(Response.json({ workspaceRun: "first", checkedAt: NOW, engines: [claude] })); });
  expect(host.querySelector("[role=dialog]")).toBeNull();
  expect(kinds(host)).toEqual(["computer", "codex"]);
  await press('[data-rail-usage="codex"] button');
  expect(host.textContent).toContain("Second");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Workspace changed" }, { status: 409 }));
  await press("[data-rail-usage-release]");
  const retry = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/release"));
  expect(JSON.parse(String(retry?.[1]?.body))).toEqual({ engine: "codex", workspaceRun: "second" });
  expect(kinds(host)).toEqual(["computer"]);
});

it("never activates a retry when the server cannot bind a report to a workspace", async () => {
  const { show, host } = await draw(false, [codex]);
  vi.mocked(fetch).mockResolvedValue(Response.json({ checkedAt: NOW, engines: [codex] }));
  await show("local");
  expect(kinds(host)).toEqual([]);
});

it("closes the active panel if polling finds the same engine on a new server", async () => {
  const { host, press, onMenu } = await draw(true, [codex]);
  await press('[data-rail-usage="codex"] button');
  vi.mocked(fetch).mockImplementation(async (url) => Response.json(String(url).includes("limit-resets")
    ? { workspaceRun: "second", checkedAt: NOW, engines: [codex] } : reading));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(kinds(host)).toEqual(["computer", "codex"]);
  expect(host.querySelector("[role=dialog]")).toBeNull();
  expect(onMenu).toHaveBeenLastCalledWith(false);
});
