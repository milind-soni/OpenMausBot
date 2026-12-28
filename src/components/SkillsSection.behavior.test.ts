import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillsLibrarySkillWire } from "../../shared/wire";

const fixture = vi.hoisted(() => ({
  values: [] as unknown[],
  index: 0,
  effects: [] as Array<{ fn: () => void | (() => void); deps?: unknown[] }>,
  modal: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = initial;
    return [fixture.values[index], (next: unknown) => { fixture.values[index] = typeof next === "function" ? (next as (current: unknown) => unknown)(fixture.values[index]) : next; }];
  },
  useRef: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = { current: initial };
    return fixture.values[index];
  },
  useMemo: (compute: () => unknown) => compute(),
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    fixture.effects.push({ fn, deps });
  },
}));
vi.mock("@/hooks/use-modal-dialog", () => ({ useModalDialog: fixture.modal }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { bots: [{ id: "bot", name: "Pepper" }], sections: ["Sales", "Finance"], config: { features: { skillsLibrary: true } } } }) }));
vi.mock("./bot-settings/BotEditorContext", () => ({ useBotEditor: () => ({ request: fixture.request }) }));

import { DepartmentsRow, SkillsSection } from "./SkillsSection";
import { SkillsSection as BotSkillsSection } from "./bot-settings/SkillsSection";
import type { Bot } from "@/state/store";

type Props = {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  disabled?: boolean;
  [key: string]: unknown;
};
function nodes(value: ReactNode): ReactElement<Props>[] {
  return Children.toArray(value).flatMap((child) => isValidElement<Props>(child) ? [child, ...nodes(child.props.children)] : []);
}
const skill = (name = "order-audit"): SkillsLibrarySkillWire => ({ name, description: "Audit orders", source: "local-import", enabled: false, everyBot: false, tags: [], version: null, importedAt: "2026-10-02T00:00:00Z", warnings: [], assignedBots: [] });
const source = "---\nname: order-audit\ndescription: Audit orders\n---\n\nCheck every line item.";
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });
function render(bot = false, botId = "bot") {
  fixture.index = 0;
  fixture.effects = [];
  return nodes(bot ? BotSkillsSection({ bot: { id: botId } as Bot }) : SkillsSection());
}
const named = (tree: ReactElement<Props>[], label: string) => tree.find((node) => node.props["aria-label"] === label)!;
const button = (tree: ReactElement<Props>[], text: string) => tree.find((node) => node.type === "button" && node.props.children === text)!;
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

beforeEach(() => {
  fixture.values = [[skill()], false, "", "", null, null, "", "", false, ""];
  fixture.modal.mockClear();
  fixture.request.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => response(options?.method === "PATCH" ? {} : url.endsWith("order-audit") ? { text: source } : { skills: [skill()] })));
});

describe("Skills library review and assignment controls", () => {
  it("shows verified full source and requires explicit approval before enabling", async () => {
    named(render(), "Enable order-audit").props.onClick!();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/skills-library/order-audit");
    const viewer = render().find((node) => typeof node.type === "function" && node.type.name === "SkillSourceDialog")!;
    const dialog = nodes((viewer.type as (props: Props) => ReactNode)(viewer.props));
    expect(dialog.find((node) => node.type === "pre")!.props.children).toBe(source);
    expect(fixture.modal).toHaveBeenCalledOnce();
    expect(button(dialog, "Enable reviewed skill")).toBeDefined();
    button(dialog, "Enable reviewed skill").props.onClick!();
    await flush();
    expect(fetch).toHaveBeenCalledWith("/api/skills-library/order-audit", expect.objectContaining({ method: "PATCH", body: '{"enabled":true}' }));
  });

  it("does not approve missing or integrity-rejected source", async () => {
    vi.mocked(fetch).mockResolvedValue(response({ error: "Skill integrity mismatch" }, false) as Response);
    named(render(), "Enable order-audit").props.onClick!();
    await flush();
    expect(fixture.values[5]).toBeNull();
    expect(fixture.values[2]).toBe("Skill integrity mismatch");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("makes a reviewed skill available to every bot from the library", async () => {
    named(render(), "Every bot").props.onClick!();
    await flush();
    expect(fetch).toHaveBeenCalledWith("/api/skills-library/order-audit", expect.objectContaining({
      method: "PATCH",
      body: '{"everyBot":true}',
    }));
  });

  it("keeps departments the server saved when the reload after it fails, so the next edit builds on them", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, options?: RequestInit) => options?.method === "PATCH"
      ? response({ departments: (JSON.parse(String(options.body)) as { departments: string[] }).departments })
      : response({ error: "the library could not be read" }, false)));
    // The row adds a department to the ones it is shown, as its picker does.
    const add = (name: string) => {
      const row = render().find((node) => node.type === DepartmentsRow)! as unknown as ReactElement<Parameters<typeof DepartmentsRow>[0]>;
      row.props.onChange([...(row.props.skill.departments ?? []), name]);
    };
    add("Sales");
    await flush();
    add("Finance");
    await flush();
    const patches = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === "PATCH").map(([, options]) => options?.body);
    expect(patches).toEqual(['{"departments":["Sales"]}', '{"departments":["Sales","Finance"]}']);
  });

  it("blocks a simultaneous second assignment and reads current assignments before the next PUT", async () => {
    const rows = [skill("alpha"), skill("beta")];
    fixture.values[0] = rows;
    let unblock!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => { unblock = resolve; });
    const writes: string[][] = [];
    let assignedSkills: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      if (options?.method === "PUT") {
        const next = JSON.parse(options.body as string).skills as string[];
        writes.push(next);
        assignedSkills = next;
        for (const row of rows) row.assignedBots = next.includes(row.name) ? [{ id: "bot", name: "Pepper" }] : [];
      }
      return response({ skills: rows, library: rows, assignedSkills }) as Response;
    }).mockImplementationOnce(() => delayed);
    const select = (name: string) => named(render(), `Assign to bot: ${name}`);
    select("alpha").props.onChange!({ target: { value: "bot" } } as never);
    select("beta").props.onChange!({ target: { value: "bot" } } as never);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([select("alpha"), select("beta")].every((node) => node.props.disabled)).toBe(true);
    unblock(response({ skills: rows }) as Response);
    await flush();
    expect(writes).toEqual([["alpha"]]);
    expect(render().find((node) => node.props["aria-label"] === "Assign to bot: alpha")).toBeUndefined();
    select("beta").props.onChange!({ target: { value: "bot" } } as never);
    await flush();
    expect(writes).toEqual([["alpha"], ["alpha", "beta"]]);
  });

  it("leaves a retired skill out of the bot's assignments when it assigns another", async () => {
    fixture.values[0] = [skill("alpha"), skill("beta")];
    vi.mocked(fetch).mockImplementation(async () => response({
      skills: [{ name: "alpha", origin: "library", via: "assigned" }], library: [{ name: "beta" }], assignedSkills: ["alpha", "retired-one"],
    }) as Response);
    named(render(), "Assign to bot: beta").props.onChange!({ target: { value: "bot" } } as never);
    await flush();
    const put = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "PUT")!;
    expect(JSON.parse(put[1]!.body as string)).toEqual({ skills: ["alpha", "beta"] });
  });

  it("keeps an assignment whose library skill a private skill of the bot hides", async () => {
    fixture.values[0] = [skill("alpha"), skill("beta")];
    vi.mocked(fetch).mockImplementation(async (url) => response(String(url) === "/api/skills-library"
      ? { skills: [{ name: "alpha" }, { name: "beta" }] }
      : { skills: [{ name: "alpha", origin: "private" }], library: [{ name: "beta" }], assignedSkills: ["alpha"] }) as Response);
    named(render(), "Assign to bot: beta").props.onChange!({ target: { value: "bot" } } as never);
    await flush();
    const put = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "PUT")!;
    expect(JSON.parse(put[1]!.body as string)).toEqual({ skills: ["alpha", "beta"] });
  });

  it("requires the same source review before enabling a per-bot library skill", async () => {
    // Hook call order: useManagedSkills owns 0-8, the assignment guard ref (9), active bot ref (10), and its note (11); the section owns 12-15.
    fixture.values = [[{ ...skill(), origin: "library" }], ["order-audit"], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async (_url, options) => options?.method ? {} : { text: source });
    named(render(true), "Enable order-audit").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledTimes(1);
    expect(fixture.request).toHaveBeenCalledWith("/api/skills-library/order-audit");
    const review = render(true).find((node) => typeof node.type === "function" && node.type.name === "SkillReviewDialog")!;
    expect(review.props.text).toBe(source);
    (review.props.onEnable as () => void)();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/skills-library/order-audit", expect.objectContaining({ method: "PATCH", body: '{"enabled":true}' }));
  });

  it("switches a skill from the bot's department off for this bot only", async () => {
    fixture.values = [[{ ...skill(), enabled: true, origin: "library", via: "department" }], [], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async () => ({}));
    named(render(true), "Disable order-audit").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills-library/order-audit", { method: "DELETE" });
    expect(fixture.request).not.toHaveBeenCalledWith("/api/skills-library/order-audit", expect.objectContaining({ method: "PATCH" }));
  });

  it.each(["assigned", "everyBot"] as const)("opts only this bot out when switching off a %s library skill", async (via) => {
    fixture.values = [[{ ...skill(), enabled: true, origin: "library", via }], ["order-audit"], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async () => ({}));
    named(render(true), "Disable order-audit").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills-library/order-audit", { method: "DELETE" });
    expect(fixture.request).not.toHaveBeenCalledWith("/api/skills-library/order-audit", expect.objectContaining({ method: "PATCH" }));
  });

  it("ignores a second toggle click while a toggle request is already in flight", async () => {
    fixture.values = [[{ ...skill(), enabled: true, origin: "library", via: "assigned" }], ["order-audit"], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    let release!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise<Record<string, never>>((resolve) => {
      release = () => resolve({});
    })).mockImplementation(async () => ({}));
    const toggleSwitch = named(render(true), "Disable order-audit");
    toggleSwitch.props.onClick!();
    toggleSwitch.props.onClick!();
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills-library/order-audit", { method: "DELETE" });
  });

  it("clears working on bot switch and ignores a stale A->B->A toggle settlement", async () => {
    const alpha = { ...skill("alpha"), enabled: true, origin: "library" as const, via: "assigned" as const };
    const beta = { ...skill("beta"), enabled: true, origin: "library" as const, via: "assigned" as const };
    fixture.values = [[alpha, beta], ["alpha", "beta"], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot-a", epoch: 0 } }, "", null, "", false, ""];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    fixture.request
      .mockImplementationOnce(() => new Promise<Record<string, never>>((resolve) => { releaseFirst = () => resolve({}); }))
      .mockImplementationOnce(async () => ({ skills: [alpha, beta], assignedSkills: ["alpha", "beta"] }))
      .mockImplementationOnce(async () => ({ skills: [alpha, beta], assignedSkills: ["alpha", "beta"] }))
      .mockImplementationOnce(() => new Promise<Record<string, never>>((resolve) => { releaseSecond = () => resolve({}); }))
      .mockImplementation(async () => ({ skills: [alpha, beta], assignedSkills: ["alpha", "beta"] }));

    named(render(true, "bot-a"), "Disable alpha").props.onClick!();
    expect(fixture.values[6]).toBe("alpha");
    expect((fixture.values[9] as { current: boolean }).current).toBe(true);

    render(true, "bot-b");
    const effectB = fixture.effects.find((entry) => entry.deps?.length === 1 && entry.deps[0] === "bot-b");
    const cleanupB = effectB?.fn();
    await flush();
    expect(fixture.values[6]).toBe("");
    expect((fixture.values[9] as { current: boolean }).current).toBe(false);
    expect(named(render(true, "bot-b"), "Disable beta").props.disabled).toBe(false);

    cleanupB?.();
    render(true, "bot-a");
    const effectA = fixture.effects.find((entry) => entry.deps?.length === 1 && entry.deps[0] === "bot-a");
    effectA?.fn();
    await flush();
    named(render(true, "bot-a"), "Disable beta").props.onClick!();
    expect(fixture.values[6]).toBe("beta");
    expect((fixture.values[9] as { current: boolean }).current).toBe(true);

    const callsBeforeStaleSettle = fixture.request.mock.calls.length;
    releaseFirst();
    await flush();
    expect(fixture.request).toHaveBeenCalledTimes(callsBeforeStaleSettle);
    expect(fixture.values[6]).toBe("beta");
    expect((fixture.values[9] as { current: boolean }).current).toBe(true);

    releaseSecond();
    await flush();
    expect(fixture.values[6]).toBe("");
    expect((fixture.values[9] as { current: boolean }).current).toBe(false);
  });

  it("warns when a disabled library skill has assignments and labels disabled skills in the bot picker", () => {
    fixture.values = [[{ ...skill(), enabled: false, assignedBots: [{ id: "bot", name: "Pepper" }] }], false, "", "", null, null, "", "", false, ""];
    const libTree = render();
    expect(libTree.some((node) => node.props.children === "Pending review")).toBe(true);
    expect(libTree.some((node) => node.props["data-library-disabled-assigned"] === "")).toBe(true);

    fixture.values = [[], [], [{ name: "order-audit", description: "Audit orders", enabled: false }, { name: "active-skill", description: "Active", enabled: true }], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    const botTree = render(true);
    const options = botTree.filter((node) => node.type === "option").map((node) => node.props.children);
    expect(options).toContain("order-audit (pending review)");
    expect(options).toContain("active-skill");
  });

  it("shows a skill from this computer with this bot's switch, and removes it from this bot after saying what stays", async () => {
    const imported = { name: "pdf", description: "Works with PDFs", enabled: true, source: "~/.claude/skills/pdf", warnings: [], origin: "imported", sourceGone: false };
    fixture.values = [[imported], [], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async (url: string, options?: RequestInit) => options?.method ? {} : url.endsWith("/skills") ? { skills: [imported] } : { text: source });
    const tree = render(true);
    expect(tree.some((node) => node.props.children === "this computer")).toBe(true);
    named(tree, "Disable pdf").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/pdf", expect.objectContaining({ method: "PATCH", body: '{"enabled":false}' }));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    named(render(true), "Remove pdf").props.onClick!();
    expect(confirm).toHaveBeenCalledWith("Remove “pdf” from this bot? OpenMausBot's imported copy stays for your other bots, and the files on your computer are not touched.");
    expect(fixture.request).not.toHaveBeenCalledWith("/api/bots/bot/skills/pdf", { method: "DELETE" });
    vi.stubGlobal("window", { confirm: vi.fn(() => true) });
    named(render(true), "Remove pdf").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/pdf", { method: "DELETE" });
    vi.unstubAllGlobals();
  });
  it("clears a skill from this computer whose source folder is gone, for every bot", async () => {
    const stale = { name: "pdf", description: "Works with PDFs", enabled: true, source: "~/.claude/skills/pdf", warnings: [], origin: "imported", sourceGone: true };
    fixture.values = [[stale], [], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async (url: string, options?: RequestInit) => options?.method ? {} : url.endsWith("/skills") ? { skills: [stale] } : { text: source });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("window", { confirm });
    named(render(true), "Remove pdf").props.onClick!();
    expect(confirm).toHaveBeenCalledWith("Remove “pdf” from OpenMausBot? Its source folder is gone, so OpenMausBot's imported copy is removed for every bot. No files on your computer are touched.");
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/pdf?scope=all-bots", { method: "DELETE" });
    vi.unstubAllGlobals();
  });
  it("puts one of the bot's own skills on all bots, and marks one already there with this bot's own switch", async () => {
    const own = { name: "invoice-check", description: "Checks invoices", enabled: true, source: "learned:conversation", warnings: [], canUseOnAllBots: true };
    const shared = { name: "client-onboarding", description: "Onboards clients", enabled: true, source: "learned:conversation", warnings: [], allBots: true };
    fixture.values = [[own, shared], [], [], "", [], false, "", "", null, { current: false }, { current: { id: "bot", epoch: 0 } }, "", null, "", false, ""];
    fixture.request.mockImplementation(async (url: string) => (url.endsWith("/all-bots") ? { kept: ["Keeper"] } : { skills: [own, shared] }));
    const tree = render(true);
    expect(tree.find((node) => node.props["aria-label"] === "Use client-onboarding on all your bots")).toBeUndefined();
    expect(tree.filter((node) => node.props.children === "All bots")).toHaveLength(1);
    named(tree, "Use invoice-check on all your bots").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/invoice-check/all-bots", { method: "POST" });
    expect(fixture.values[11]).toBe("These bots keep their own different copy: Keeper");
    named(render(true), "Disable client-onboarding").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/client-onboarding", expect.objectContaining({ method: "PATCH", body: '{"enabled":false}' }));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    named(render(true), "Remove client-onboarding").props.onClick!();
    expect(confirm).toHaveBeenCalledWith("Remove “client-onboarding” from all your bots?");
    expect(fixture.request).not.toHaveBeenCalledWith("/api/bots/bot/skills/client-onboarding", expect.objectContaining({ method: "DELETE" }));
    vi.stubGlobal("window", { confirm: vi.fn(() => true) });
    named(render(true), "Remove client-onboarding").props.onClick!();
    await flush();
    expect(fixture.request).toHaveBeenCalledWith("/api/bots/bot/skills/client-onboarding/all-bots", { method: "DELETE" });
    vi.unstubAllGlobals();
  });
});
