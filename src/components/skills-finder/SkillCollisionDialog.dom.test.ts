// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SkillImportConflict, WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { SkillCollisionDialog } from "./SkillCollisionDialog";

vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => vi.fn(),
  useStoreSelector: <T,>(select: (state: object) => T) => select({ bots: [], sections: [] }),
}));

const { SkillsFinderPage } = await import("./SkillsFinderPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDENTICAL_CONFLICT: SkillImportConflict = {
  name: "deploy-helper",
  existingSha256: "a".repeat(64),
  incomingSha256: "a".repeat(64),
  existingVersion: "1.0.0",
  incomingVersion: "1.0.0",
  identical: true,
  existingScope: { allBots: false, departments: ["Ops"], bots: [] },
};

const VERSION_CONFLICT: SkillImportConflict = {
  name: "deploy-helper",
  existingSha256: "a".repeat(64),
  incomingSha256: "b".repeat(64),
  existingVersion: "1.0.0",
  incomingVersion: "1.2.0",
  identical: false,
  existingScope: { allBots: true, departments: [], bots: [] },
};

const EXISTING_SKILL: WorkspaceSkillItem = {
  id: "ws:deploy-helper",
  name: "deploy-helper",
  description: "Deploys releases",
  origin: "workspace",
  source: "Local folder",
  sourceKind: "local",
  enabled: true,
  scope: { allBots: true, departments: [], bots: [] },
  botOff: [],
  editable: true,
  readOnly: false,
  warnings: [],
  files: ["SKILL.md"],
  importedAt: "2026-12-23T00:00:00.000Z",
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
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

describe("SkillCollisionDialog", () => {
  it("highlights Assign existing when files are identical and dispatches merge-scope", () => {
    const onResolve = vi.fn();
    act(() => root.render(createElement(SkillCollisionDialog, {
      conflicts: [IDENTICAL_CONFLICT],
      formatScope: () => "Ops",
      busy: false,
      error: "",
      onClose: vi.fn(),
      onResolve,
    })));

    expect(host.textContent).toContain("deploy-helper already exists");
    expect(host.textContent).toContain("Identical files");
    expect(host.textContent).toContain("Assigned to: Ops");

    const primary = host.querySelector<HTMLButtonElement>(".ui-button-primary")!;
    expect(primary.dataset.collisionAction).toBe("merge-scope");
    act(() => primary.click());
    expect(onResolve).toHaveBeenCalledWith("merge-scope");
  });

  it("highlights Replace existing when versions differ and supports explicit Keep both", () => {
    const onResolve = vi.fn();
    act(() => root.render(createElement(SkillCollisionDialog, {
      conflicts: [VERSION_CONFLICT],
      formatScope: () => "All bots",
      busy: false,
      error: "",
      onClose: vi.fn(),
      onResolve,
    })));

    expect(host.textContent).toContain("Version 1.0.0 -> 1.2.0");
    const primary = host.querySelector<HTMLButtonElement>(".ui-button-primary")!;
    expect(primary.dataset.collisionAction).toBe("update");

    act(() => primary.click());
    expect(onResolve).toHaveBeenCalledWith("update");

    const keepBoth = host.querySelector<HTMLButtonElement>('[data-collision-action="rename"]')!;
    act(() => keepBoth.click());
    expect(onResolve).toHaveBeenCalledWith("rename");
  });

  it("shows plural title for multiple conflicts and cancels cleanly", () => {
    const onClose = vi.fn();
    act(() => root.render(createElement(SkillCollisionDialog, {
      conflicts: [IDENTICAL_CONFLICT, { ...VERSION_CONFLICT, name: "second-skill" }],
      formatScope: () => "All bots",
      busy: false,
      error: "",
      onClose,
      onResolve: vi.fn(),
    })));

    expect(host.textContent).toContain("2 skills already exist");
    const cancel = [...host.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    act(() => cancel.click());
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("SkillsFinderPage collision flow", () => {
  it("asks before duplicating, pauses Delete shortcuts while modal is open, and retries with chosen policy", async () => {
    const importBodies: Array<Record<string, unknown>> = [];
    const deleteRequests: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://x");
      const method = init?.method ?? "GET";
      if (method === "DELETE") deleteRequests.push(pathname);
      if (pathname.endsWith("/import")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        importBodies.push(body);
        if (body.onCollision === "ask") {
          return new Response(
            JSON.stringify({ error: "A skill with this name already exists.", conflicts: [IDENTICAL_CONFLICT] }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ skills: [EXISTING_SKILL], errors: [] }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ skills: [EXISTING_SKILL], computerLocations: [], linkedFolders: [], localAvailable: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }));

    act(() => root.render(createElement(SkillsFinderPage, {})));
    await settle();

    // Select existing skill so Delete would normally remove it.
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true })); });
    await settle();

    const picker = document.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(picker, "files", {
      value: [new File(["---\nname: deploy-helper\ndescription: Deploys\n---\nGo\n"], "SKILL.md")],
    });
    act(() => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();

    expect(importBodies).toHaveLength(1);
    expect(importBodies[0]!.onCollision).toBe("ask");
    expect(document.body.textContent).toContain("deploy-helper already exists");

    // Delete shortcut must be blocked while collision dialog is open.
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
    await settle();
    expect(deleteRequests).toEqual([]);

    const assign = document.querySelector<HTMLButtonElement>('[data-collision-action="merge-scope"]')!;
    act(() => assign.click());
    await settle();

    expect(importBodies).toHaveLength(2);
    expect(importBodies[1]!.onCollision).toBe("merge-scope");
    expect(document.body.textContent).not.toContain("deploy-helper already exists");
  });
});
