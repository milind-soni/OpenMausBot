import { afterEach, describe, expect, it } from "vitest";

import type { PublishedApp } from "../../shared/published-apps";
import { knownPublishedApp, rememberPublishedApps } from "./published-apps";

function app(url: string): PublishedApp {
  return { id: "a1", source: "page", title: "Invoices", url, bot: { id: "b1", name: "Ada" }, publishedAt: 1, access: "link", canDelete: true };
}

afterEach(() => rememberPublishedApps([]));

describe("a published app's address", () => {
  it("finds the app a reply links while the list's own address is readable", () => {
    rememberPublishedApps([app("https://invoices.example.test/report")]);
    expect(knownPublishedApp("https://invoices.example.test/report/2026")?.id).toBe("a1");
    expect(knownPublishedApp("https://invoices.example.test/other")).toBeUndefined();
    expect(knownPublishedApp("not a url")).toBeUndefined();
  });

  it("is skipped, not thrown over, when the server sent an address this build cannot parse", () => {
    rememberPublishedApps([app("not a url")]);
    expect(knownPublishedApp("https://invoices.example.test/report")).toBeUndefined();
    expect(knownPublishedApp("not a url")).toBeUndefined();
  });
});