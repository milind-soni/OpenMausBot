// @vitest-environment happy-dom
// The per-account boxes in a real DOM: ticking every listed account keeps them as a limit, so an account connected
// later stays off until it is ticked too.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { ConnectorScopesControl } from "./AccessSection";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("ConnectorScopesControl access level", () => {
  const levels = (scopes: Parameters<typeof ConnectorScopesControl>[0]["scopes"]) => {
    flushSync(() => root.render(createElement(ConnectorScopesControl, { connectedSlugs: ["gmail"], scopes, onChange: () => {} })));
    const group = host.querySelector<HTMLElement>("[data-scope-level]")!;
    return { group, buttons: [...group.querySelectorAll("button")] };
  };

  it.each([[undefined, "Off"], ["read", "Read"], ["write", "Read & write"]] as const)("fills only the chosen level (%s)", (level, label) => {
    const { group, buttons } = levels({ apps: level ? { gmail: level } : {} });
    const chosen = buttons.filter((button) => button.getAttribute("aria-pressed") === "true");
    expect(chosen.map((button) => button.textContent)).toEqual([label]);
    expect(chosen[0]!.className).toContain("bg-ink/[0.14]");
    for (const other of buttons.filter((button) => button !== chosen[0])) expect(other.className).not.toContain("bg-ink/[0.14]");
    expect(group.className).not.toMatch(/\bbg-(card|menu|raised)\b/);
  });
});

describe("ConnectorScopesControl accounts", () => {
  const accounts = { gmail: [{ id: "ca_work", alias: "work", status: "ACTIVE" }, { id: "ca_home", name: "home", status: "ACTIVE" }] };
  const render = (scopes: Parameters<typeof ConnectorScopesControl>[0]["scopes"], onChange: (next: unknown) => void) =>
    flushSync(() => root.render(createElement(ConnectorScopesControl, { connectedSlugs: ["gmail"], accounts, scopes, onChange })));
  const box = (alias: string) => [...host.querySelectorAll("label")].find((label) => label.textContent === alias)!.querySelector("input")!;

  it("keeps a limit when the last unticked account is ticked back", () => {
    const changes: unknown[] = [];
    render({ apps: { gmail: "read" }, accounts: { gmail: ["ca_work"] } }, (next) => changes.push(next));
    expect(box("work").checked).toBe(true);
    expect(box("home (ca_home)").checked).toBe(false);
    flushSync(() => box("home (ca_home)").click());
    expect(changes).toEqual([{ apps: { gmail: "read" }, accounts: { gmail: ["ca_work", "ca_home"] } }]);
  });

  it("tells two sign-ins of one address apart, and says which account doesn't work", () => {
    const gmail = [{ id: "ca_1", name: "ada@example.com", status: "EXPIRED" }, { id: "ca_2", name: "ada@example.com", status: "ACTIVE" }];
    flushSync(() => root.render(createElement(ConnectorScopesControl, { connectedSlugs: ["gmail"], accounts: { gmail }, scopes: { apps: { gmail: "read" } }, onChange: () => {} })));
    expect([...host.querySelectorAll("label")].map((label) => label.textContent)).toEqual(["ada@example.com (ca_1) · expired", "ada@example.com (ca_2)"]);
  });

  it("starts a limit from every connected account when one is unticked", () => {
    const changes: unknown[] = [];
    render({ apps: { gmail: "read" } }, (next) => changes.push(next));
    flushSync(() => box("work").click());
    expect(changes).toEqual([{ apps: { gmail: "read" }, accounts: { gmail: ["ca_home"] } }]);
  });
});
