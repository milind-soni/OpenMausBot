// @vitest-environment happy-dom
import { createElement, useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PageBoundary } from "./PageBoundary";

function Broken() {
  useEffect(() => {
    throw new TypeError("desktop.shown is not a function");
  }, []);
  return createElement("p", null, "the page");
}

describe("PageBoundary", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the page up, with the error and a reload, when a part of it throws in an effect", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, null, createElement(Broken))));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.textContent).toContain("This page hit an error.");
    expect(host.textContent).toContain("desktop.shown is not a function");
    // Where it broke: the fixed area and the failing component's name, and no address of its file.
    const where = host.querySelector("[data-crash-where]")?.textContent ?? "";
    expect(where).toMatch(/^Where: \S+ · Broken$/);
    expect(where).not.toMatch(/[/\\:]\S/);
    expect(host.querySelector("button")?.textContent).toBe("Reload");
    root.unmount();
    host.remove();
  });

  it("keeps the workspace frame around the reload action when the main page fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, {
      children: createElement(Broken),
      frameError: page => createElement("section", null, page),
    })));
    await vi.waitFor(() => expect(host.querySelector("section [role=alert] button")?.textContent).toBe("Reload"));
    root.unmount();
  });

  it("shows the page itself while nothing throws", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PageBoundary, null, createElement("p", null, "the page"))));
    expect(host.textContent).toBe("the page");
    root.unmount();
    host.remove();
  });
});
