import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { chatgptAccountDirectory, chatgptAccountSignsInByDevice } from "./codex-account-home.ts";

const plan = { authMode: "chatgpt-plan" };

it("a ChatGPT plan account signs in with a device code on a server of the person's own, and in the browser in the desktop app", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-plan-home-"));
  const on = (install: "global" | "npx" | "docker" | "podman-service" | "source", env: NodeJS.ProcessEnv = {}) =>
    chatgptAccountSignsInByDevice(plan, env, "chatgpt-plan", { dataDir, install: () => install });
  // A VPS or another computer set up with npm, npx, Docker or Podman has no browser that can finish the sign-in.
  for (const install of ["global", "npx", "docker", "podman-service"] as const) expect(on(install), install).toBe(true);
  // The desktop app's own server and a source checkout keep the browser sign-in.
  expect(on("global", { OMB_DESKTOP_PARENT: "1" })).toBe(false);
  expect(on("source")).toBe(false);
  // A Cloud always uses the device code.
  expect(on("source", { OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "m", OMB_CLOUD_ADMIN_URL: "https://admin.example.test", OMB_CLOUD_BOOTSTRAP_SECRET: "s".repeat(32), OMB_PUBLIC_URL: "https://home.example.test" })).toBe(true);
  // A server account that already holds a browser sign-in keeps it.
  mkdirSync(chatgptAccountDirectory("chatgpt-plan", dataDir), { recursive: true });
  writeFileSync(join(chatgptAccountDirectory("chatgpt-plan", dataDir), "credentials.json"), "{}");
  expect(on("global")).toBe(false);
  // Only ChatGPT plan accounts are concerned.
  expect(chatgptAccountSignsInByDevice({}, {}, "codex", { dataDir, install: () => "global" })).toBe(false);
});
