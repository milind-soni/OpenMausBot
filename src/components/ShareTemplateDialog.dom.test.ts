// @vitest-environment happy-dom
// A department's Save as template: into the team's own templates first; publishing to the community is a second step
// that says it makes the template public before anything is published.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateCard } from "../../shared/share-card";

const fixture = vi.hoisted(() => ({
  admin: true as boolean | null,
  team: "Acme" as string | null,
  exported: vi.fn(),
  added: vi.fn(async () => ({ replaced: false })),
  published: vi.fn(),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: fixture.team ? { team: { id: "acme", name: fixture.team } } : {} }, dispatch: vi.fn() }) };
});
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
vi.mock("@/lib/template-share", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/template-share")>(),
  exportTemplate: fixture.exported,
  addToTeamTemplates: fixture.added,
  publishTemplate: fixture.published,
}));
vi.mock("./Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));

const { ShareTemplateDialog } = await import("./ShareTemplateDialog");

const card: TemplateCard = {
  id: "tpl-marketing", scope: "department", name: "Marketing", tagline: "", avatars: [{ key: "echo", name: "Echo", color: "green" }],
  counts: { bots: 1, skills: 0, routines: 0, apps: 0 }, redacted: 0, skipped: [], status: "draft", scrubbed: { paths: 0, emails: 0, phones: 0, names: 0 },
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const buttons = () => [...dialog().querySelectorAll<HTMLButtonElement>("button")].map((button) => button.textContent?.trim());
const press = async (label: string) => {
  flushSync(() => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === label)!.click());
  await settle();
};
const open = async () => {
  flushSync(() => root.render(createElement(ShareTemplateDialog, { target: { department: "Marketing" }, onClose: () => {} })));
  await settle();
};

beforeEach(() => {
  fixture.admin = true;
  fixture.team = "Acme";
  fixture.exported.mockReset().mockResolvedValue(card);
  fixture.added.mockClear();
  fixture.published.mockReset().mockResolvedValue({ ...card, status: "published", link: "https://example.test/marketing" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  document.body.innerHTML = "";
});

describe("a department's Save as template", () => {
  it("leads with the team's own templates, and keeps publishing to the community a second step", async () => {
    await open();
    expect(dialog().querySelector("h2")?.textContent).toBe("Save Marketing as a template");
    const primary = dialog().querySelector<HTMLButtonElement>("[data-template-team]")!;
    expect(primary.textContent).toBe("Add to Acme's templates");
    expect(primary.className).toContain("ui-button-primary");
    expect(dialog().querySelector("[data-template-publish-step]")!.className).not.toContain("ui-button-primary");
    expect(dialog().textContent, "nothing public is offered at once").not.toContain("Publishing makes it public on GitHub.");
    expect(dialog().querySelector("[data-template-author]")).toBeNull();

    await press("Add to Acme's templates");
    expect(fixture.added).toHaveBeenCalledWith("tpl-marketing");
    expect(dialog().textContent).toContain("Acme");

    await press("Publish to community…");
    expect(fixture.published, "the first click only asks").not.toHaveBeenCalled();
    expect(dialog().querySelector("[data-template-public-step]")?.textContent).toBe("Publishing makes it public on GitHub.");
    expect(buttons()).toContain("Cancel");
    await press("Cancel");
    expect(dialog().querySelector("[data-template-team]")).not.toBeNull();

    await press("Publish to community…");
    await press("Publish to community");
    expect(fixture.published).toHaveBeenCalledOnce();
    expect(buttons(), "once published, the private choices are still there").toEqual(expect.arrayContaining(["Add to Acme's templates", "Save folder…", "Copy link"]));
    expect(buttons()).not.toContain("Cancel");
  });

  it("keeps the private choices beside Try again when publishing fails", async () => {
    fixture.published.mockRejectedValue(new Error("GitHub said no"));
    await open();
    await press("Publish to community…");
    await press("Publish to community");
    expect(buttons()).toEqual(expect.arrayContaining(["Add to Acme's templates", "Save folder…", "Try again"]));
    expect(dialog().querySelector("[data-template-team]")!.className, "Try again is the one primary").not.toContain("ui-button-primary");
  });

  it("leads with Save folder where there are no team templates to add to", async () => {
    fixture.admin = false;
    await open();
    expect(dialog().querySelector("[data-template-team]")).toBeNull();
    expect(dialog().querySelector("[data-template-save]")!.className).toContain("ui-button-primary");
    expect(buttons()).toContain("Publish to community…");
  });
});
