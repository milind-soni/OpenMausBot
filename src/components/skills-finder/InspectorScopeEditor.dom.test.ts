// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { SkillDeviceEntry, SkillScope, WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { InspectorScopeEditor } from "./InspectorScopeEditor";
import type { FinderBotSummary } from "./finder-model";

const BOTS: FinderBotSummary[] = [
  { id: "bot-scout", name: "Scout", section: "Ops" },
  { id: "bot-writer", name: "Writer", section: "Docs" },
];
const DEPARTMENTS = ["Docs", "Ops"];
const DEVICES: SkillDeviceEntry[] = [
  { id: "local", label: "This computer", kind: "local", status: "online", botIds: ["bot-scout"] },
  { id: "cloud", label: "MausBot Cloud", kind: "cloud", status: "online", botIds: ["bot-writer"] },
];

vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => vi.fn(),
  useStoreSelector: <T,>(select: (state: object) => T) => select({
    bots: BOTS,
    sections: DEPARTMENTS,
  }),
}));

const { SkillsFinderPage } = await import("./SkillsFinderPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_SKILL: WorkspaceSkillItem = {
  id: "ws:deploy-helper",
  name: "deploy-helper",
  description: "Checks release gates",
  origin: "workspace",
  source: "Local folder",
  sourceKind: "local",
  enabled: true,
  scope: { allBots: false, departments: ["Ops"], bots: [] },
  botOff: [],
  editable: true,
  readOnly: false,
  warnings: [],
  files: ["SKILL.md"],
  importedAt: "2026-12-24T00:00:00.000Z",
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

describe("InspectorScopeEditor", () => {
  it("toggles All bots, departments, bots, and devices with normalized scopes", () => {
    const onUpdateScope = vi.fn();
    act(() => root.render(createElement(InspectorScopeEditor, {
      skill: BASE_SKILL,
      scopeLabel: "Ops",
      bots: BOTS,
      departments: DEPARTMENTS,
      devices: DEVICES,
      busy: false,
      onUpdateScope,
    })));

    // Add Docs department beside Ops.
    const docsBtn = host.querySelector<HTMLButtonElement>('[data-scope-dept="Docs"]')!;
    expect(docsBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => docsBtn.click());
    expect(onUpdateScope).toHaveBeenLastCalledWith(BASE_SKILL, {
      allBots: false,
      departments: ["Docs", "Ops"],
      bots: [],
    });

    // Add individual bot Writer.
    const writerBtn = host.querySelector<HTMLButtonElement>('[data-scope-bot="bot-writer"]')!;
    act(() => writerBtn.click());
    expect(onUpdateScope).toHaveBeenLastCalledWith(BASE_SKILL, {
      allBots: false,
      departments: ["Ops"],
      bots: ["bot-writer"],
    });

    // Add device local.
    const localBtn = host.querySelector<HTMLButtonElement>('[data-scope-device="local"]')!;
    act(() => localBtn.click());
    expect(onUpdateScope).toHaveBeenLastCalledWith(BASE_SKILL, {
      allBots: false,
      departments: ["Ops"],
      bots: [],
      devices: ["local"],
    });

    // Switch All bots on.
    const allSwitch = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => allSwitch.click());
    expect(onUpdateScope).toHaveBeenLastCalledWith(BASE_SKILL, {
      allBots: true,
      departments: [],
      bots: [],
    });
  });

  it("shows bot search filter when more than 8 bots exist and displays botOff count", () => {
    const manyBots: FinderBotSummary[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `bot-${idx}`,
      name: idx === 7 ? "ZetaOps" : `Bot ${idx}`,
      section: "Ops",
    }));
    act(() => root.render(createElement(InspectorScopeEditor, {
      skill: { ...BASE_SKILL, scope: { allBots: false, departments: [], bots: [] }, botOff: ["bot-1", "bot-2"] },
      scopeLabel: "No bots",
      bots: manyBots,
      departments: DEPARTMENTS,
      devices: [],
      busy: false,
      onUpdateScope: vi.fn(),
    })));

    expect(host.textContent).toContain("No bots");
    expect(host.textContent).toContain("Off for 2 bots");
    const filter = host.querySelector<HTMLInputElement>('input[aria-label="Filter bots"]')!;
    expect(filter).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, "zeta");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelectorAll("[data-scope-bot]")).toHaveLength(1);
    expect(host.textContent).toContain("ZetaOps");
  });

  it("keeps hidden or unknown assigned bots visible so they can be removed", () => {
    const onUpdateScope = vi.fn();
    act(() => root.render(createElement(InspectorScopeEditor, {
      skill: { ...BASE_SKILL, scope: { allBots: false, departments: [], bots: ["bot-hidden", "bot-orphan"] } },
      scopeLabel: "2 bots",
      bots: [...BOTS, { id: "bot-hidden", name: "HiddenBot", hidden: true }],
      departments: DEPARTMENTS,
      devices: [],
      busy: false,
      onUpdateScope,
    })));

    const hiddenBtn = host.querySelector<HTMLButtonElement>('[data-scope-bot="bot-hidden"]')!;
    const orphanBtn = host.querySelector<HTMLButtonElement>('[data-scope-bot="bot-orphan"]')!;
    expect(hiddenBtn.getAttribute("aria-pressed")).toBe("true");
    expect(orphanBtn.getAttribute("aria-pressed")).toBe("true");
    act(() => orphanBtn.click());
    expect(onUpdateScope).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: BASE_SKILL.id }),
      { allBots: false, departments: [], bots: ["bot-hidden"] },
    );
  });

  it("renders read-only scope summaries for library, linked, and bot skills, and nothing for computer skills", () => {
    for (const [origin, expected] of [
      ["library", "Managed in shared skills settings."],
      ["linked", "Follows its linked folder."],
      ["bot", "Private to this bot."],
    ] as const) {
      act(() => root.render(createElement(InspectorScopeEditor, {
        skill: { ...BASE_SKILL, origin, readOnly: origin !== "bot" },
        scopeLabel: "Ops",
        bots: BOTS,
        departments: DEPARTMENTS,
        devices: [],
        busy: false,
        onUpdateScope: vi.fn(),
      })));
      expect(host.textContent).toContain(expected);
      expect(host.querySelector('[role="switch"]')).toBeNull();
    }

    act(() => root.render(createElement(InspectorScopeEditor, {
      skill: { ...BASE_SKILL, origin: "computer", readOnly: true },
      scopeLabel: "Local",
      bots: BOTS,
      departments: DEPARTMENTS,
      devices: [],
      busy: false,
      onUpdateScope: vi.fn(),
    })));
    expect(host.textContent).toBe("");
  });
});

describe("SkillsFinderPage inspector scope editing with undo", () => {
  it("updates scope via PATCH and restores previous scope on Undo", async () => {
    let currentSkill: WorkspaceSkillItem = {
      ...BASE_SKILL,
      scope: { allBots: true, departments: [], bots: [] },
    };
    const patches: SkillScope[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://x");
      const method = init?.method ?? "GET";
      if (method === "PATCH" && pathname.includes("/item/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { scope?: SkillScope };
        if (body.scope) {
          patches.push(body.scope);
          currentSkill = { ...currentSkill, scope: body.scope };
        }
        return new Response(JSON.stringify({ skill: currentSkill }), { headers: { "content-type": "application/json" } });
      }
      if (pathname.endsWith("/file")) {
        return new Response(JSON.stringify({ path: "SKILL.md", content: "# Deploy helper\n" }), { headers: { "content-type": "application/json" } });
      }
      return new Response(
        JSON.stringify({ skills: [currentSkill], computerLocations: [], linkedFolders: [], devices: DEVICES, localAvailable: false }),
        { headers: { "content-type": "application/json" } },
      );
    }));

    act(() => root.render(createElement(SkillsFinderPage, {})));
    await settle();

    // Select the skill so FinderInspector opens.
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true })); });
    await settle();

    // Switch All bots off in the Inspector scope editor.
    const scopeSwitch = document.querySelector<HTMLButtonElement>('[data-scope-editor] [role="switch"]')!;
    expect(scopeSwitch.getAttribute("aria-checked")).toBe("true");
    act(() => scopeSwitch.click());
    await settle();

    expect(patches).toEqual([{ allBots: false, departments: [], bots: [] }]);
    expect(document.body.textContent).toContain("Updated deploy-helper.");

    // Click Undo in the path bar to restore All bots.
    const undoBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Undo")!;
    expect(undoBtn).not.toBeUndefined();
    act(() => undoBtn.click());
    await settle();

    expect(patches).toEqual([
      { allBots: false, departments: [], bots: [] },
      { allBots: true, departments: [], bots: [] },
    ]);
  });
});
