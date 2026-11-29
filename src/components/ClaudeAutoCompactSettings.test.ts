// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { parseClaudeAutoCompactTokens } from "../../shared/claude-autocompact";
import { ClaudeAutoCompactSettings } from "./ClaudeAutoCompactSettings";

const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));

const olderServerConfig = { rooms: { turnTimeoutMinutes: 5 }, composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" } };

let host: HTMLDivElement;
let root: Root;
const render = () => flushSync(() => root.render(createElement(ClaudeAutoCompactSettings)));
const input = () => host.querySelector<HTMLInputElement>("#claude-autocompact")!;
const type = (value: string) => {
  const field = input();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  flushSync(() => field.dispatchEvent(new Event("input", { bubbles: true })));
};
const blur = () => flushSync(() => input().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  fixture.config = undefined;
  fixture.dispatch.mockImplementation((action: { type: string; config?: Record<string, unknown> }) => {
    if (action.type === "configStatus") fixture.config = action.config;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("parseClaudeAutoCompactTokens", () => {
  it("takes a whole number from 100,000 to 1,000,000, or empty for the default", () => {
    expect(parseClaudeAutoCompactTokens("")).toBeNull();
    expect(parseClaudeAutoCompactTokens("  ")).toBeNull();
    expect(parseClaudeAutoCompactTokens("300000")).toBe(300_000);
    expect(parseClaudeAutoCompactTokens("300,000")).toBe(300_000);
    expect(parseClaudeAutoCompactTokens("100000")).toBe(100_000);
    expect(parseClaudeAutoCompactTokens("1000000")).toBe(1_000_000);
    for (const bad of ["99999", "1000001", "300k", "1.5", "-200000", "abc"]) expect(parseClaudeAutoCompactTokens(bad)).toBeUndefined();
  });

  it("reads the grouped numbers the translated hints show, but never a decimal or a separator alone", () => {
    expect(parseClaudeAutoCompactTokens("100.000")).toBe(100_000);
    expect(parseClaudeAutoCompactTokens("1.000.000")).toBe(1_000_000);
    expect(parseClaudeAutoCompactTokens("300\u00a0000")).toBe(300_000);
    expect(parseClaudeAutoCompactTokens("1\u202f000\u202f000")).toBe(1_000_000);
    expect(parseClaudeAutoCompactTokens("3,00,000")).toBe(300_000);
    for (const bad of [",", " , ", ".", "300000.5", "300.000,5", "30.0000"]) expect(parseClaudeAutoCompactTokens(bad)).toBeUndefined();
  });
});

describe("ClaudeAutoCompactSettings", () => {
  it("is empty, meaning each model's default, when the server sends no setting", () => {
    fixture.config = olderServerConfig;
    render();
    expect(input().value).toBe("");
    expect(input().placeholder).toBe("Default");
  });

  it("shows the window the server confirmed", () => {
    fixture.config = { ...olderServerConfig, context: { claudeAutoCompactTokens: 300_000 } };
    render();
    expect(input().value).toBe("300000");
  });

  it("saves the number, and clears it with null when the field is emptied", async () => {
    fixture.config = olderServerConfig;
    const saved = { ...olderServerConfig, context: { claudeAutoCompactTokens: 400_000 } };
    fixture.api.mockResolvedValueOnce(saved);
    render();
    type("400000");
    blur();
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ context: { claudeAutoCompactTokens: 400_000 } }) });
    await vi.waitFor(() => expect(input().disabled).toBe(false));
    render();
    const cleared = { ...olderServerConfig, context: { claudeAutoCompactTokens: null } };
    fixture.api.mockResolvedValueOnce(cleared);
    type("");
    blur();
    await vi.waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ context: { claudeAutoCompactTokens: null } }) }));
    await vi.waitFor(() => expect(input().value).toBe(""));
  });

  it("refuses a number out of range without saving", () => {
    fixture.config = olderServerConfig;
    render();
    type("50000");
    blur();
    expect(fixture.api).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Enter a whole number from 100,000 to 1,000,000, or leave it empty.");
  });
});
