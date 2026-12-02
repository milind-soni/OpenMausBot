// @vitest-environment happy-dom
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { ThreadFilterBar } from "./ThreadFilterBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ThreadFilterBar", () => {
  it("opens a rounded popover menu instead of a native select list", async () => {
    const owners = [{ key: "bot:a", name: "MausBot" }];
    const changes: Array<{ owner?: { key: string }; status?: string }> = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(ThreadFilterBar, {
        owners,
        filter: {},
        onChange: (filter) => { changes.push(filter); },
      }));
    });
    expect(host.querySelector("select")).toBeNull();
    const status = host.querySelector<HTMLButtonElement>('[data-testid="inbox-filter-status"] button')!;
    await act(async () => { status.click(); });
    const menu = document.body.querySelector('[role="listbox"]')!;
    expect(menu.className).toContain("rounded-");
    expect(menu.className).toContain("bg-menu");
    await act(async () => { menu.querySelector<HTMLButtonElement>('[data-value="working"]')!.click(); });
    expect(changes.at(-1)?.status).toBe("working");
    const owner = host.querySelector<HTMLButtonElement>('[data-testid="inbox-filter-owner"] button')!;
    await act(async () => { owner.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[role="listbox"] [data-value="bot:a"]')!.click(); });
    expect(changes.at(-1)?.owner?.key).toBe("bot:a");
    await act(async () => { owner.click(); });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[role="listbox"] [data-value=""]')!.click(); });
    expect(changes.at(-1)?.owner).toBeUndefined();
  });
});