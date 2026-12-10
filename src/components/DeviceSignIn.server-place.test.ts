// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { DeviceSignInProgress, type DeviceSignInStatus } from "./DeviceSignIn";

const waiting: DeviceSignInStatus = {
  phase: "waiting", flowId: "fixture-flow", authorizationUrl: "https://auth.openai.com/codex/device",
  userCode: "ABCD-12345", expiresAt: "2030-01-01T12:00:00.000Z",
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { setLocale("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function render(place: object) {
  const remote = (place as { local?: boolean }).local === false;
  vi.stubGlobal("ogb", { platform: "darwin", ...(remote ? {} : { openExternal: vi.fn(async () => {}) }), workspaces: { state: async () => place } });
  flushSync(() => root.render(createElement(DeviceSignInProgress, { auth: waiting })));
}

it("on a server's page, a device sign-in offers Copy link for another browser beside the button that opens this one", async () => {
  render({ local: false, name: "croissant.home.arpa", origin: "http://croissant.home.arpa:3001" });
  await vi.waitFor(() => expect(host.querySelector("[data-copy-sign-in-link]")).not.toBeNull());
  expect(host.querySelector("a[href='https://auth.openai.com/codex/device']")).not.toBeNull();
});

it("on this computer's own page, it shows no Copy link", async () => {
  render({ local: true, name: "This computer" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector("[data-copy-sign-in-link]")).toBeNull();
  expect(host.textContent).toContain("ABCD-12345");
});
