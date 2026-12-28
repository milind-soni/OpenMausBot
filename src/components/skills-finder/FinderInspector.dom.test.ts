// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";

vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => vi.fn(),
  useStoreSelector: <T,>(select: (state: object) => T) => select({ bots: [], sections: [] }),
}));

const { FinderInspector } = await import("./FinderInspector");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SKILL: WorkspaceSkillItem = {
  id: "ws:changelog", name: "changelog", description: "Writes it", origin: "workspace", source: "local", sourceKind: "local",
  enabled: true, scope: { allBots: true, departments: [], bots: [] }, botOff: [], editable: true, readOnly: false, warnings: [],
  files: ["SKILL.md", "run.sh"], importedAt: "2026-12-11T00:00:00.000Z",
};

const FILES: Record<string, string> = {
  "SKILL.md": "# Changelog\n\nWrite short notes.\n",
  "run.sh": "echo hi\n",
};

let host: HTMLDivElement;
let root: Root;
const onSaveFile = vi.fn(async (_skill: WorkspaceSkillItem, _path: string, _content: string) => {});

beforeEach(() => {
  setLocale("en");
  onSaveFile.mockReset();
  onSaveFile.mockImplementation(async () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://x").searchParams.get("path") ?? "";
    if (path === "bad.md") return new Response(JSON.stringify({ error: "Could not read file." }), { status: 500, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ content: FILES[path] ?? "" }), { headers: { "content-type": "application/json" } });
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

async function show(selectedFile: string, onSaveError?: (message: string) => void): Promise<void> {
  const nothing = vi.fn();
  const props = {
    skill: SKILL, pluginSkills: [], locationLabel: "", selectedFile, busy: false, onSaveError,
    onSelectFile: nothing, onToggleEnabled: nothing, onSaveFile, onCreateFile: nothing, onDeleteFile: nothing, onDuplicate: nothing,
    onCopyToWorkspace: nothing, onRemove: nothing, onTogglePlugin: nothing, onRemovePlugin: nothing, onClose: nothing,
  } as ComponentProps<typeof FinderInspector>;
  act(() => root.render(createElement(FinderInspector, props)));
  await settle();
}

async function editAndSave(text: string): Promise<void> {
  act(() => host.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
  await settle();
  const area = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
}

describe("the Skills Finder inspector when you switch files", () => {
  it("does not put a save that finishes late on the file now shown", async () => {
    let release!: () => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await show("SKILL.md");
    await editAndSave("# Changelog\n\nEdited.\n");
    expect(onSaveFile).toHaveBeenCalledWith(SKILL, "SKILL.md", "# Changelog\n\nEdited.\n");
    await show("run.sh");
    await act(async () => release());
    await settle();
    expect(host.querySelector("pre")?.textContent).toBe("echo hi\n");
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
    await settle();
    expect(host.querySelector("textarea")!.value).toBe("echo hi\n");
  });

  it("reports a save that fails after you left the file, naming the file", async () => {
    const onSaveError = vi.fn();
    let fail!: (reason: Error) => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    await show("SKILL.md", onSaveError);
    await editAndSave("Edited");
    await show("run.sh", onSaveError);
    await act(async () => fail(new Error("Could not save file.")));
    await settle();
    expect(onSaveError).toHaveBeenCalledWith("SKILL.md: Could not save file.");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("pre")?.textContent).toBe("echo hi\n");
  });

  it("still shows a failed save under the file you are on", async () => {
    const onSaveError = vi.fn();
    onSaveFile.mockRejectedValueOnce(new Error("Could not save file."));
    await show("SKILL.md", onSaveError);
    await editAndSave("Edited");
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not save file.");
    expect(host.querySelector("textarea")?.value).toBe("Edited");
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it("does not leave the last file's text under a file that failed to load", async () => {
    await show("SKILL.md");
    expect(host.textContent).toContain("Write short notes.");
    await show("bad.md");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not read file.");
    expect(host.textContent).not.toContain("Write short notes.");
  });
});
