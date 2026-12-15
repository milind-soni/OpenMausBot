// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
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
  "SKILL.md": "---\nname: changelog\n---\n# Changelog\n\nWrite **short** notes.",
  "run.sh": "echo hi\n",
  "NOTES.md": "Intro\n\n[//]: # (note only the source shows)\n",
};

let host: HTMLDivElement;
let root: Root;
const onSaveFile = vi.fn(async () => {});

beforeEach(() => {
  setLocale("en");
  onSaveFile.mockClear();
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://x");
    if (url.searchParams.get("path") === "bad.md") return new Response(JSON.stringify({ error: "Could not read file." }), { status: 500, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ content: FILES[url.searchParams.get("path") ?? ""] ?? "" }), { headers: { "content-type": "application/json" } });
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

async function show(selectedFile: string, skill: WorkspaceSkillItem = SKILL, onSaveError?: (message: string) => void): Promise<void> {
  const nothing = vi.fn();
  const props = {
    skill, pluginSkills: [], locationLabel: "", selectedFile, busy: false, onSaveError,
    onSelectFile: nothing, onToggleEnabled: nothing, onSaveFile, onCreateFile: nothing, onDeleteFile: nothing, onDuplicate: nothing,
    onCopyToWorkspace: nothing, onRemove: nothing, onTogglePlugin: nothing, onRemovePlugin: nothing, onClose: nothing,
  } as ComponentProps<typeof FinderInspector>;
  act(() => root.render(createElement(FinderInspector, props)));
  await settle();
}

const edit = async () => {
  act(() => host.querySelector<HTMLButtonElement>("[data-finder-edit]")!.click());
  await settle();
};
const toolbarButton = (key: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${t(`markdownEditor.${key}` as "markdownEditor.bold")}"]`)!;

describe("a Markdown file in the Skills Finder", () => {
  it("is drawn as Markdown, with the skill's header as a code block", async () => {
    await show("SKILL.md");
    expect(host.querySelector(".md-heading")?.textContent).toBe("Changelog");
    expect(host.querySelector("strong")?.textContent).toBe("short");
    expect(host.querySelector("pre")?.textContent).toContain("name: changelog");
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("opens in the editor with a toolbar and the raw text", async () => {
    await show("SKILL.md");
    await edit();
    expect(host.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(host.querySelector("textarea")!.value).toBe(FILES["SKILL.md"]);
  });

  it("saves what the toolbar made", async () => {
    await show("SKILL.md");
    await edit();
    const area = host.querySelector("textarea")!;
    const at = area.value.indexOf("short");
    act(() => { area.focus(); area.setSelectionRange(at, at + 5); });
    act(() => toolbarButton("italic").click());
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    await settle();
    expect(onSaveFile).toHaveBeenCalledWith(SKILL, "SKILL.md", FILES["SKILL.md"]!.replace("**short**", "***short***"));
  });

  it("saves with Ctrl+S from the editor", async () => {
    await show("SKILL.md");
    await edit();
    act(() => { host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })); });
    await settle();
    expect(onSaveFile).toHaveBeenCalledTimes(1);
  });

  it("goes back to the drawn text after Cancel", async () => {
    await show("SKILL.md");
    await edit();
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === t("common.cancel"))!.click());
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector(".md-heading")?.textContent).toBe("Changelog");
  });
});

describe("the source of a Markdown file", () => {
  const toggle = (label: "chat.showRawMarkdown" | "chat.showRenderedMarkdown") => host.querySelector<HTMLButtonElement>(`button[aria-label="${t(label)}"]`);

  it("can be shown instead of the drawn text, and shows what drawing hides", async () => {
    await show("NOTES.md");
    expect(host.textContent).not.toContain("note only the source shows");
    act(() => toggle("chat.showRawMarkdown")!.click());
    expect(host.querySelector("pre")?.textContent).toContain("note only the source shows");
    act(() => toggle("chat.showRenderedMarkdown")!.click());
    expect(host.textContent).not.toContain("note only the source shows");
  });

  it("is what a skill you cannot edit opens with", async () => {
    await show("NOTES.md", { ...SKILL, editable: false, readOnly: true });
    expect(host.querySelector("pre")?.textContent).toContain("note only the source shows");
    expect(host.querySelector(".md-heading")).toBeNull();
    act(() => toggle("chat.showRenderedMarkdown")!.click());
    expect(host.textContent).not.toContain("note only the source shows");
  });

  it("is not offered for a file that is not Markdown", async () => {
    await show("run.sh");
    expect(toggle("chat.showRawMarkdown")).toBeNull();
    expect(toggle("chat.showRenderedMarkdown")).toBeNull();
  });
});

describe("switching files in the Skills Finder", () => {
  it("does not put a save that finishes late on the file now shown", async () => {
    let release!: () => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await show("SKILL.md");
    await edit();
    const area = host.querySelector("textarea")!;
    act(() => { area.focus(); area.setSelectionRange(0, 3); });
    act(() => toolbarButton("bold").click());
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    await show("run.sh");
    act(() => release());
    await settle();
    expect(host.querySelector("pre")?.textContent).toBe("echo hi\n");
    await edit();
    expect(host.querySelector("textarea")!.value).toBe("echo hi\n");
  });

  it("reports a save that fails after you left the file, and says which file", async () => {
    const onSaveError = vi.fn();
    let fail!: (reason: Error) => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    await show("SKILL.md", SKILL, onSaveError);
    await edit();
    act(() => { host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })); });
    await show("run.sh", SKILL, onSaveError);
    await act(async () => fail(new Error("Could not save file.")));
    await settle();
    expect(onSaveError).toHaveBeenCalledWith("SKILL.md: Could not save file.");
    expect(host.querySelector("pre")?.textContent).toBe("echo hi\n");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows a save that fails on the file you are still on under the editor, not elsewhere", async () => {
    const onSaveError = vi.fn();
    onSaveFile.mockRejectedValueOnce(new Error("Could not save file."));
    await show("SKILL.md", SKILL, onSaveError);
    await edit();
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not save file.");
    expect(host.querySelector("textarea")).not.toBeNull();
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it("keeps the file that is saving locked, and leaves another file free", async () => {
    let release!: () => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await show("SKILL.md");
    await edit();
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    expect(host.querySelector("textarea")!.readOnly).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-finder-save]")!.disabled).toBe(true);

    await show("NOTES.md");
    await edit();
    expect(host.querySelector("textarea")!.readOnly).toBe(false);
    expect(host.querySelector<HTMLButtonElement>("[data-finder-save]")!.disabled).toBe(false);
    act(() => release());
    await settle();
  });

  it("starts one save, not two, when Ctrl+S is pressed twice in a plain text file", async () => {
    let release!: () => void;
    onSaveFile.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await show("run.sh");
    await edit();
    const area = () => host.querySelector("textarea")!;
    const press = () => act(() => { area().dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })); });
    press();
    press();
    expect(onSaveFile).toHaveBeenCalledTimes(1);
    expect(area().readOnly).toBe(true);
    act(() => release());
    await settle();
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("does not let an older save that finishes unlock a newer one", async () => {
    const releases: Array<() => void> = [];
    onSaveFile.mockImplementation(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    await show("SKILL.md");
    await edit();
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    await show("NOTES.md");
    await edit();
    act(() => host.querySelector<HTMLButtonElement>("[data-finder-save]")!.click());
    expect(releases).toHaveLength(2);

    act(() => releases[0]!());
    await settle();
    expect(host.querySelector("textarea")!.readOnly).toBe(true);
    act(() => releases[1]!());
    await settle();
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("does not leave the last file's text under a file that failed to load", async () => {
    await show("SKILL.md");
    expect(host.textContent).toContain("short");
    await show("bad.md");
    expect(host.textContent).not.toContain("short");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("any other file in the Skills Finder", () => {
  it("stays plain text, with a plain editor and no toolbar", async () => {
    await show("run.sh");
    expect(host.querySelector(".md-heading")).toBeNull();
    expect(host.querySelector("pre")?.textContent).toBe("echo hi\n");
    await edit();
    expect(host.querySelector('[role="toolbar"]')).toBeNull();
    expect(host.querySelector("textarea")!.value).toBe("echo hi\n");
  });
});
