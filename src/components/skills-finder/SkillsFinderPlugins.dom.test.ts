// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginReview, WorkspaceSkillItem } from "../../../shared/workspace-skills";
import type { FinderInspector as Inspector } from "./FinderInspector";

vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => vi.fn(),
  useStoreSelector: <T,>(select: (state: object) => T) => select({ bots: [], sections: [] }),
}));

const { FinderInspector } = await import("./FinderInspector");
const { SkillsFinderPage } = await import("./SkillsFinderPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SKILL: WorkspaceSkillItem = {
  id: "ws:changelog", name: "changelog", description: "Writes it", origin: "workspace", source: "release-kit", sourceKind: "local",
  enabled: true, scope: { allBots: true, departments: [], bots: [] }, botOff: [], editable: true, readOnly: false, warnings: [], files: ["SKILL.md"],
  importedAt: "2026-12-11T00:00:00.000Z", plugin: { name: "release-kit" },
};
const REVIEW: PluginReview = {
  name: "other-kit", description: "", digest: "d", installed: false, notAdded: [], commands: [],
  skills: [{ name: "tagger", description: "Tags", scripts: 0, warnings: [] }],
};

let host: HTMLDivElement;
let root: Root;
let requests: string[];

beforeEach(() => {
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, "http://x");
    const method = init?.method ?? "GET";
    requests.push(`${method} ${pathname}`);
    const body = pathname.endsWith("/import") ? { skills: [], plugin: REVIEW }
      : pathname.endsWith("/file") ? { content: "" }
        : { skills: [SKILL], computerLocations: [], linkedFolders: [], localAvailable: false };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const press = async (key: string, init: KeyboardEventInit = {}) => {
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init })); });
  await settle();
};

describe("shortcuts", () => {
  const removals = () => requests.filter((request) => request.startsWith("DELETE"));

  it("remove the selected skill, but not while a plugin review is open over it", async () => {
    act(() => root.render(createElement(SkillsFinderPage, {})));
    await settle();
    await press("a", { ctrlKey: true });
    const picker = host.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(picker, "files", { value: [new File(["PK"], "other-kit.zip")] });
    act(() => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(document.body.textContent).toContain("other-kit");

    await press("Delete");
    expect(removals()).toEqual([]);

    const cancel = [...document.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    act(() => cancel.click());
    await press("Delete");
    expect(removals()).toHaveLength(1);
  });
});

describe("a plugin's switch for one bot", () => {
  const show = async (...pluginSkills: WorkspaceSkillItem[]) => {
    const nothing = vi.fn();
    const props = {
      skill: pluginSkills[0]!, pluginSkills, locationLabel: "", selectedFile: "SKILL.md", botContextId: "scout", busy: false,
      onSelectFile: nothing, onToggleEnabled: nothing, onSaveFile: nothing, onCreateFile: nothing, onDeleteFile: nothing, onDuplicate: nothing,
      onCopyToWorkspace: nothing, onRemove: nothing, onTogglePlugin: nothing, onRemovePlugin: nothing, onClose: nothing,
    } as ComponentProps<typeof Inspector>;
    act(() => root.render(createElement(FinderInspector, props)));
    await settle();
    const toggle = host.querySelector<HTMLButtonElement>('[role=switch][aria-label="Use this plugin with this bot"]')!;
    return { on: toggle.getAttribute("aria-checked"), disabled: toggle.disabled };
  };
  const off = { ...SKILL, id: "ws:tagger", name: "tagger", enabled: false };

  it("is off and says why when none of its skills is on", async () => {
    expect(await show(off)).toEqual({ on: "false", disabled: true });
    expect(host.textContent).toContain("All its skills are off.");
  });

  it("follows the skills that are on", async () => {
    expect(await show(off, SKILL)).toEqual({ on: "true", disabled: false });
    expect(await show(off, { ...SKILL, botOff: ["scout"] })).toEqual({ on: "false", disabled: false });
  });
});
