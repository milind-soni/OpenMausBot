// @vitest-environment happy-dom
// A Settings page that loads on demand stays the same page once it is on screen: a fold opened or a key typed on it
// survives the window drawing again (a save, a config change), and the window hears when the page arrives.
import { Component, createElement, startTransition, useState, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

vi.mock("./FeaturesPage", () => ({
  FeaturesPage: function FeaturesPage() {
    const [open, setOpen] = useState(false);
    return createElement("div", { "data-probe-page": "" },
      createElement("button", { type: "button", "data-probe-fold": "", "aria-expanded": open, onClick: () => setOpen(true) }),
      open ? createElement("input", { "data-probe-draft": "" }) : null);
  },
}));

vi.mock("./StoragePage", () => { throw new Error("chunk gone"); });

vi.mock("./AppPages", () => {
  const page = (name: string) => () => createElement("div", { "data-probe-app": name });
  return { AppPage: page("app"), GeneralPage: page("general"), AppearancePage: page("appearance"), PrivacyPage: page("privacy") };
});

class Boundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(error: Error) { return { error: error.message }; }
  render() { return this.state.error ? createElement("p", { "data-probe-error": "" }, this.state.error) : this.props.children; }
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const shell = (n: number) => ({ ctx: {}, place: { name: `Home ${n}` }, page: "features", anchor: null, go: () => {} }) as unknown as SettingsShell;

describe("a Settings page that loads on demand", () => {
  it("opens without a recovered error when its code came with another page's", async () => {
    const { SettingsPageBody } = await import("./SettingsPageBody");
    const recovered = vi.fn(), container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container, { onRecoverableError: recovered });
    for (const page of ["general", "appearance", "privacy"] as const) {
      await act(async () => startTransition(() => root!.render(createElement(SettingsShellContext.Provider, { value: shell(1) }, createElement(SettingsPageBody, { page, key: page })))));
      await vi.waitFor(() => expect(container.querySelector(`[data-probe-app="${page}"]`)).not.toBeNull(), { timeout: 10_000 });
    }
    expect(recovered).not.toHaveBeenCalled();
  });

  it("keeps what the person did on it when the window draws again after it arrived", async () => {
    const { SettingsPageBody } = await import("./SettingsPageBody");
    const shown = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const draw = (n: number) => root!.render(createElement(SettingsShellContext.Provider, { value: shell(n) },
      createElement(SettingsPageBody, { page: "features", onShown: shown })));

    await act(async () => draw(1));
    await vi.waitFor(() => expect(container.querySelector("[data-probe-page]")).not.toBeNull(), { timeout: 10_000 });
    expect(shown).toHaveBeenCalledTimes(1);
    const page = container.querySelector("[data-probe-page]");
    act(() => container.querySelector<HTMLButtonElement>("[data-probe-fold]")!.click());
    const draft = container.querySelector<HTMLInputElement>("[data-probe-draft]")!;
    draft.value = "sk-typed-draft";

    await act(async () => draw(2));
    expect(container.querySelector("[data-probe-page]")).toBe(page);
    expect(container.querySelector("[data-probe-fold]")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector<HTMLInputElement>("[data-probe-draft]")?.value).toBe("sk-typed-draft");
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("draws a page that is already loaded at once, with no loading cards and no second arrival", async () => {
    const { SettingsPageBody, preloadSettingsPage } = await import("./SettingsPageBody");
    await preloadSettingsPage("features");
    const shown = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(createElement(SettingsShellContext.Provider, { value: shell(1) },
      createElement(SettingsPageBody, { page: "features", onShown: shown }))));
    expect(container.querySelector("[data-probe-page]")).not.toBeNull();
    expect(container.querySelector("[data-settings-skeleton]")).toBeNull();
    expect(shown).not.toHaveBeenCalled();
  });

  it("lets a page whose code fails to load reach the error boundary instead of loading forever", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { SettingsPageBody } = await import("./SettingsPageBody");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Boundary, null, createElement(SettingsShellContext.Provider, { value: shell(1) },
      createElement(SettingsPageBody, { page: "storage" })))));
    await vi.waitFor(() => expect(container.querySelector("[data-probe-error]")).not.toBeNull(), { timeout: 10_000 });
    expect(container.querySelector("[data-settings-skeleton]")).toBeNull();
  });
});
