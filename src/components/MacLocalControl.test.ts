import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SettingsLook } from "./SettingsPrimitives";

const fixture = vi.hoisted(() => ({
  localComputer: { available: false, message: "Accessibility required; grant access in System Settings" } as DesktopCapabilities["localComputer"],
}));
vi.stubGlobal("window", {
  ogb: { platform: "darwin", permOpenSettings: vi.fn(), relaunch: vi.fn() },
});
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" }, localComputer: fixture.localComputer }, ready: true }),
}));

const { MacLocalControl } = await import("./MacLocalControl");
afterAll(() => vi.unstubAllGlobals());

describe("Mac local computer status", () => {
  it("shows the recorded Accessibility failure and its matching recovery actions", () => {
    const markup = renderToStaticMarkup(createElement(MacLocalControl));
    expect(markup).toContain("Accessibility is required for MausBot");
    expect(markup).toContain("Open Accessibility Settings");
    expect(markup).toContain("Relaunch MausBot");
    expect(markup).not.toContain("Open Screen Recording Settings");
    expect(markup).toContain("Driver detail");
    expect(markup).toContain(">Not now</button>");
    expect(markup).toContain(">Don&#x27;t ask again</button>");
  });

  it("does not turn a missing reason into a claimed permission diagnosis", () => {
    fixture.localComputer = { available: false, status: "unavailable" } as DesktopCapabilities["localComputer"];
    const markup = renderToStaticMarkup(createElement(MacLocalControl));
    expect(markup).toContain("Local computer control is not ready");
    expect(markup).not.toContain("Accessibility is required");
    expect(markup).not.toContain("Relaunch MausBot</button>");
  });

  it("offers no permission repair on a Mac too old for the driver", () => {
    fixture.localComputer = { available: false, status: "unavailable", reasonCode: "macos-version-unsupported", message: "Local desktop control needs macOS 15 Sequoia or later." } as DesktopCapabilities["localComputer"];
    expect(renderToStaticMarkup(createElement(MacLocalControl))).toBe("");
  });

  it("does not offer host repair actions to a remote renderer", () => {
    fixture.localComputer = { available: false, status: "unavailable", reasonCode: "remote-server" } as DesktopCapabilities["localComputer"];
    expect(renderToStaticMarkup(createElement(MacLocalControl))).toBe("");
  });

  it("hides the card after Not now until the app starts again", async () => {
    vi.resetModules();
    const isolated = await import("./MacLocalControl");
    fixture.localComputer = { available: false, message: "Accessibility required; grant access in System Settings" } as DesktopCapabilities["localComputer"];
    expect(renderToStaticMarkup(createElement(isolated.MacLocalControl))).toContain("Allow control of this computer");
    isolated.hideMacLocalControlUntilRelaunch();
    expect(renderToStaticMarkup(createElement(isolated.MacLocalControl))).toBe("");
    expect(renderToStaticMarkup(createElement(MacLocalControl))).toContain("Allow control of this computer");
  });

  it("does not open Screen Recording settings after Not now during the Accessibility step", async () => {
    vi.resetModules();
    const isolated = await import("./MacLocalControl");
    const open = vi.fn(async (pane: string) => { if (pane === "accessibility") isolated.hideMacLocalControlUntilRelaunch(); });
    await isolated.openMacControlSettings(open);
    expect(open.mock.calls).toEqual([["accessibility"]]);

    vi.resetModules();
    const fresh = await import("./MacLocalControl");
    const openAll = vi.fn(async () => {});
    await fresh.openMacControlSettings(openAll);
    expect(openAll.mock.calls).toEqual([["accessibility"], ["screen"]]);
  });

  it("hides the card outside Settings and offers re-enabling inside Settings when prompts are turned off", () => {
    fixture.localComputer = {
      available: false,
      status: "unavailable",
      reasonCode: "permission-prompts-disabled",
      message: "macOS Accessibility and Screen Recording permission prompts are turned off in Settings.",
    } as DesktopCapabilities["localComputer"];
    expect(renderToStaticMarkup(createElement(MacLocalControl))).toBe("");
    const inSettings = renderToStaticMarkup(
      createElement(SettingsLook.Provider, { value: true }, createElement(MacLocalControl)),
    );
    expect(inSettings).toContain("macOS permission prompts are off");
    expect(inSettings).toContain("Turn back on");
    expect(inSettings).not.toContain("Allow control of this computer");
  });
});
