// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginReview } from "../../../shared/workspace-skills";
import { readDropEventPayloads } from "./finder-drop";
import { PluginReviewDialog } from "./PluginReviewDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEW: PluginReview = {
  name: "release-kit",
  version: "1.2.0",
  description: "Ships releases",
  digest: "d",
  installed: false,
  skills: [
    { name: "changelog", description: "Writes it", scripts: 2, warnings: [] },
    { name: "broken", description: "", scripts: 0, warnings: [], error: "SKILL.md has no name." },
  ],
  commands: [
    { name: "ship", description: "Ships it", scripts: 0, warnings: [] },
    { name: "goal", description: "", scripts: 0, warnings: [], error: "/goal is already a command of the app." },
  ],
  notAdded: [{ kind: "hooks", names: ["PreToolUse"] }],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (plugin: PluginReview) => {
  const onAdd = vi.fn();
  act(() => root.render(createElement(PluginReviewDialog, { plugin, busy: false, error: "", onClose: vi.fn(), onAdd })));
  return { onAdd, addButton: host.querySelector<HTMLButtonElement>(".ui-button-primary")! };
};

describe("PluginReviewDialog", () => {
  it("lists the skills, what is skipped and what is not added", () => {
    const { onAdd, addButton } = show(REVIEW);

    for (const text of ["release-kit 1.2.0", "changelog", "SKILL.md has no name.", "Commands: only a person runs these, as /name", "/ship", "/goal is already", "Hooks", "PreToolUse"]) expect(host.textContent).toContain(text);
    act(() => addButton.click());
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it.each([
    ["is already added", { ...REVIEW, installed: true }],
    ["has no skill or command that can be added", { ...REVIEW, skills: REVIEW.skills.slice(1), commands: REVIEW.commands!.slice(1) }],
  ])("cannot add a plugin that %s", (_label, plugin) => {
    expect(show(plugin).addButton.disabled).toBe(true);
    expect(host.querySelector("[role=alert]")).not.toBeNull();
  });

  it("can add a plugin that has only commands", () => {
    expect(show({ ...REVIEW, skills: [] }).addButton.disabled).toBe(false);
  });
});

describe("dropping a folder", () => {
  it("keeps the files that make it a plugin and leaves other hidden ones out", async () => {
    const file = (name: string) => ({ isFile: true, isDirectory: false, name, file: (cb: (file: File) => void) => cb(new File(["{}"], name)) });
    const folder = (name: string, children: object[]) => {
      let left = children;
      return {
        isFile: false,
        isDirectory: true,
        name,
        createReader: () => ({ readEntries: (cb: (entries: object[]) => void) => { const batch = left; left = []; cb(batch); } }),
      };
    };
    const entry = folder("kit", [folder(".claude-plugin", [file("plugin.json")]), file(".mcp.json"), file(".env"), folder(".git", [file("config")])]);

    const [payload] = await readDropEventPayloads({ items: [{ webkitGetAsEntry: () => entry }] } as unknown as DataTransfer);

    expect(payload?.kind === "files" && payload.files.map((item) => item.path)).toEqual(["kit/.claude-plugin/plugin.json", "kit/.mcp.json"]);
  });
});
