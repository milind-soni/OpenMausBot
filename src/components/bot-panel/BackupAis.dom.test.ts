// @vitest-environment happy-dom
// Simple's Bot settings card for a bot's backup AIs, in a real DOM: the same model menu as Model, the bot's own list.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ instances: [] as InstanceInfo[], dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: { ...original.initialState, instances: fixture.instances },
      dispatch: fixture.dispatch,
      refreshInstances: () => Promise.resolve(),
      refreshModels: () => Promise.resolve(),
    }),
  };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, readAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("../Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));

const { BackupAis, MAX_BACKUPS } = await import("./BackupAis");

const engine = (instanceId: string, displayName: string, driverKind: string, models: Array<[string, string]>): InstanceInfo => ({
  instanceId, displayName, driverKind, access: "subscription", enabled: true,
  snapshot: { state: "available", version: "1", authenticated: true },
  models: { default: models[0]![0], options: models.map(([id, label]) => ({ id, label })) },
}) as unknown as InstanceInfo;

const claude = engine("claude", "Claude", "claudeAgent", [["claude-sonnet-5", "Claude Sonnet 5"]]);
const codex = engine("codex", "Codex", "codex", [["gpt-5.5", "GPT-5.5"], ["gpt-5.5-mini", "GPT-5.5 mini"]]);
const gemini = engine("gemini", "Gemini", "geminiAgent", [["gemini-3-pro", "Gemini 3 Pro"]]);
const grok = engine("grok", "Grok", "grok", [["grok-5", "Grok 5"]]);

const bot = (fallback?: Bot["fallback"], overrides: Partial<Bot> = {}): Bot => ({
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", soul: "",
  notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
  ...(fallback ? { fallback } : {}),
  ...overrides,
});

let host: HTMLDivElement;
let root: Root;
const onChange = vi.fn();
const render = (fallback?: Bot["fallback"], overrides: Partial<Bot> = {}) => flushSync(() => root.render(createElement(BackupAis, { bot: bot(fallback, overrides), onChange })));
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const click = (element: Element | null | undefined) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
};
const menu = () => document.querySelector<HTMLElement>("[data-backup-menu]");
const providers = () => [...(menu()?.querySelectorAll("[data-simple-provider]") ?? [])].map((group) => group.getAttribute("data-simple-provider"));
const modelRow = (label: string) => [...(menu()?.querySelectorAll<HTMLElement>("[data-menu-row]") ?? [])]
  .find((row) => row.getAttribute("aria-label")?.startsWith(label));

beforeEach(() => {
  fixture.instances.splice(0, fixture.instances.length, claude, codex, gemini);
  fixture.dispatch.mockReset();
  onChange.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("a bot's backup AIs in Simple", () => {
  it("say when they are used, with no switch to turn them on", () => {
    render();
    const card = host.querySelector("[data-panel-row=backups]")!;
    expect(card.textContent).toContain("Used only when Scout's AI is at its usage limit or can't start on a message.");
    expect(card.textContent).toContain("After a usage limit resets, the conversation goes back.");
    expect(card.querySelector('[role="switch"], input[type="checkbox"]')).toBeNull();
    expect(host.querySelectorAll("[data-backup]")).toHaveLength(0);
  });

  it("adds one from the same model menu, never offering the bot's own AI", async () => {
    render();
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    expect(menu()?.getAttribute("aria-label")).toBe("Choose a backup AI");
    expect(providers()).toEqual(["codex", "gemini"]);
    expect(menu()?.querySelector("[data-current-model]")).toBeNull();
    click(modelRow("GPT-5.5 mini"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "codex", model: "gpt-5.5-mini" }]);
    expect(host.querySelector("[data-panel-action=backup-add]")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("changes one in place, offering only AIs no other backup uses", async () => {
    render([{ instanceId: "codex", model: "gpt-5.5" }, { instanceId: "gemini", model: "gemini-3-pro" }]);
    const rows = host.querySelectorAll("[data-backup]");
    expect([...rows].map((row) => row.querySelector("[data-panel-action=backup-change]")?.getAttribute("aria-label")))
      .toEqual(["Backup 1: GPT-5.5", "Backup 2: Gemini 3 Pro"]);
    click(rows[0]!.querySelector("[data-panel-action=backup-change]"));
    await settle();
    expect(providers()).toEqual(["codex"]);
    expect(menu()?.querySelector("[data-current-model]")?.textContent).toContain("GPT-5.5");
    click(modelRow("GPT-5.5 mini"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "codex", model: "gpt-5.5-mini" }, { instanceId: "gemini", model: "gemini-3-pro" }]);
  });

  it("keeps the row (and so the focus in it) when its model changes", () => {
    render([{ instanceId: "codex", model: "gpt-5.5" }]);
    const row = host.querySelector("[data-backup]");
    render([{ instanceId: "codex", model: "gpt-5.5-mini" }]);
    expect(host.querySelector("[data-backup]"), "the same row, not a new one").toBe(row);
  });

  it("removes one and keeps the rest in order", () => {
    render([{ instanceId: "codex", model: "gpt-5.5" }, { instanceId: "gemini", model: "gemini-3-pro" }]);
    const remove = host.querySelector('[data-backup="codex"] [data-panel-action=backup-remove]');
    expect(remove?.getAttribute("aria-label")).toBe("Remove GPT-5.5 from backups");
    click(remove);
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "gemini", model: "gemini-3-pro" }]);
  });

  it("saves only the selected backup's model-specific reasoning and can restore the provider default", () => {
    const [model] = codex.models.options;
    fixture.instances.splice(1, 1, { ...codex, models: { ...codex.models, options: [{ ...model!, effortLevels: ["low", "medium"] }] } });
    const backup = { instanceId: "codex", model: "gpt-5.5" };
    const other = { instanceId: "gemini", model: "gemini-3-pro" };
    render([backup, other]);
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Reasoning · gpt-5.5"]')!;
    expect([...picker.options].map((option) => option.value)).toEqual(["", "low", "medium"]);
    expect(picker.selectedOptions[0]?.textContent).toBe("Provider default");
    picker.value = "medium";
    flushSync(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith([{ ...backup, effort: "medium" }, other]);
    render([{ ...backup, effort: "medium" }, other]);
    picker.value = "";
    flushSync(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith([backup, other]);
  });

  it("saves the provider's variant id when a backup model advertises named reasoning modes", () => {
    const model = gemini.models.options[0]!;
    const instance = { ...gemini, capabilities: { ...gemini.capabilities, modelVariants: true },
      models: { ...gemini.models, options: [{ ...model, variants: [{ id: "thinking-medium", label: "Medium" }] }] } };
    fixture.instances.splice(2, 1, instance as InstanceInfo);
    const backup = { instanceId: gemini.instanceId, model: model.id };
    render([backup]);
    const picker = host.querySelector<HTMLSelectElement>("select")!;
    expect([...picker.options].map((option) => option.textContent)).toEqual(["Provider default", "Medium"]);
    picker.value = "thinking-medium";
    flushSync(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onChange).toHaveBeenCalledWith([{ ...backup, variant: "thinking-medium" }]);
  });

  it("stops offering Add at the most the bot can keep", () => {
    const full = Array.from({ length: MAX_BACKUPS }, (_, index) => ({ instanceId: `engine-${index}`, model: "m" }));
    render(full);
    expect(host.querySelectorAll("[data-backup]")).toHaveLength(MAX_BACKUPS);
    expect(host.querySelector("[data-panel-action=backup-add]")).toBeNull();
    expect(host.querySelector("[data-backup]")?.textContent).toContain("Unavailable");
  });

  it("offers the bot's own account too, without its own model, and says it shares the usage limit", async () => {
    fixture.instances.splice(0, 1, engine("claude", "Claude", "claudeAgent", [["claude-sonnet-5", "Claude Sonnet 5"], ["claude-opus-5", "Claude Opus 5"]]));
    render();
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    expect(providers()).toEqual(["claude", "codex", "gemini"]);
    expect(menu()!.querySelector('[data-simple-provider="claude"]')?.textContent).toContain("Same account as the main AI: it shares the usage limit.");
    expect(menu()!.querySelector('[data-simple-provider="codex"]')?.textContent).not.toContain("Same account");
    expect(modelRow("Claude Sonnet 5")).toBeUndefined();
    click(modelRow("Claude Opus 5"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "claude", model: "claude-opus-5" }]);
  });

  it("allows a second backup on one account, never the same model twice", async () => {
    render([{ instanceId: "codex", model: "gpt-5.5" }]);
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    expect(providers()).toEqual(["codex", "gemini"]);
    const labels = [...menu()!.querySelectorAll("[data-menu-row]")].map((row) => row.getAttribute("aria-label") ?? "");
    expect(labels.filter((label) => label.startsWith("GPT-5.5") && !label.startsWith("GPT-5.5 mini"))).toEqual([]);
    click(modelRow("GPT-5.5 mini"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "codex", model: "gpt-5.5" }, { instanceId: "codex", model: "gpt-5.5-mini" }]);
  });

  it("lists two backups on one account as separate rows and removes the right one", () => {
    render([{ instanceId: "codex", model: "gpt-5.5" }, { instanceId: "codex", model: "gpt-5.5-mini" }]);
    const rows = host.querySelectorAll("[data-backup]");
    expect([...rows].map((row) => row.querySelector("[data-panel-action=backup-change]")?.getAttribute("aria-label")))
      .toEqual(["Backup 1: GPT-5.5", "Backup 2: GPT-5.5 mini"]);
    click(rows[1]!.querySelector("[data-panel-action=backup-remove]"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "codex", model: "gpt-5.5" }]);
  });

  it("marks a saved backup that cannot take over this bot's turn", () => {
    fixture.instances.push(grok);
    render([{ instanceId: "grok", model: "grok-5" }]);
    const warning = host.querySelector("[data-backup-incompatible=workspace]")!;
    expect(warning.textContent).toBe("Won't take over");
    expect(warning.getAttribute("title")).toContain("project folder");
  });

  it("refuses to add a backup that cannot keep the project folder", async () => {
    fixture.instances.push(grok);
    render();
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    click(modelRow("Grok 5"));
    expect(onChange).not.toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "error",
      message: expect.stringMatching(/project folder/),
    }));
    expect(menu()).not.toBeNull();
  });

  it("accepts Grok Build unless the bot needs This computer below Full access", async () => {
    const claudeLocal = { ...claude, capabilities: { localComputerMcp: true } } as InstanceInfo;
    const grokBuild = {
      ...engine("grok-build", "Grok Build", "grokBuild", [["grok-code", "Grok Code"]]),
      capabilities: { localComputerMcp: "full-access" },
    } as InstanceInfo;
    fixture.instances.splice(0, fixture.instances.length, claudeLocal, grokBuild);

    render(undefined, { approvalMode: "ask" });
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    click(modelRow("Grok Code"));
    expect(onChange).toHaveBeenCalledWith([{ instanceId: "grok-build", model: "grok-code" }]);
    expect(menu()).toBeNull();

    onChange.mockReset();
    fixture.dispatch.mockReset();
    render(undefined, { approvalMode: "ask", computer: "local" });
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    click(modelRow("Grok Code"));
    expect(onChange).not.toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "error",
      message: expect.stringMatching(/tools or attachments/),
    }));
    expect(menu()).not.toBeNull();
  });

  it("marks a saved Grok Build backup that cannot control This computer below Full access", () => {
    const claudeLocal = { ...claude, capabilities: { localComputerMcp: true } } as InstanceInfo;
    const grokBuild = {
      ...engine("grok-build", "Grok Build", "grokBuild", [["grok-code", "Grok Code"]]),
      capabilities: { localComputerMcp: "full-access" },
    } as InstanceInfo;
    fixture.instances.splice(0, fixture.instances.length, claudeLocal, grokBuild);
    render([{ instanceId: "grok-build", model: "grok-code" }], { approvalMode: "ask", computer: "local" });
    expect(host.querySelector("[data-backup-incompatible=tools]")).not.toBeNull();
  });

  it("closes its menu on Escape without letting the key close the panel", async () => {
    render();
    click(host.querySelector("[data-panel-action=backup-add]"));
    await settle();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    flushSync(() => (document.activeElement ?? menu())!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(menu()).toBeNull();
    expect(document.activeElement?.getAttribute("data-panel-action")).toBe("backup-add");
  });
});
