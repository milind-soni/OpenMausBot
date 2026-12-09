// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { UpdaterState } from "@/types/ogb";
import { AutoUpdatesRow } from "./AppSettingsRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

function bridge(automatic: boolean | undefined) {
  let listener: ((state: UpdaterState) => void) | null = null;
  const setAutomatic = vi.fn(async (on: boolean) => {
    const next: UpdaterState = { status: "idle", automatic: on };
    listener?.(next);
    return next;
  });
  const onState = (cb: (state: UpdaterState) => void) => {
    listener = cb;
    cb({ status: "idle", ...(automatic === undefined ? {} : { automatic }) });
    return () => { listener = null; };
  };
  Object.assign(window, { ogb: { updater: { check: vi.fn(), install: vi.fn(), onState, setAutomatic } } });
  return setAutomatic;
}

const mount = async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(AutoUpdatesRow)); });
};
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]');

beforeEach(() => { setLocale("en"); host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; });

it("Settings → Updates shows automatic updates on by default, and the person can turn them off and back on", async () => {
  const setAutomatic = bridge(undefined);
  await mount();
  expect(host.textContent).toContain("Install updates automatically");
  expect(host.textContent).toContain("nothing downloads or installs until you choose Check for updates");
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");

  await act(async () => { toggle()!.click(); });
  expect(setAutomatic).toHaveBeenLastCalledWith(false);
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");

  await act(async () => { toggle()!.click(); });
  expect(setAutomatic).toHaveBeenLastCalledWith(true);
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
});

it("an app that kept automatic updates off shows the switch off", async () => {
  bridge(false);
  await mount();
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
});

it("a build without the switch shows no row", async () => {
  Object.assign(window, { ogb: { updater: { check: vi.fn(), install: vi.fn(), onState: (cb: (state: UpdaterState) => void) => { cb({ status: "idle" }); return () => {}; } } } });
  await mount();
  expect(toggle()).toBeNull();
});
