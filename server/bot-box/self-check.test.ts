// The probe is launched as `<process.execPath> <probeScript>`. Under a packaged Electron host process.execPath is
// the Electron binary, which only runs a Node script with RunAsNode on — without it the mandatory self-check
// produces no probe results at all and a required box refuses (issue #8582).
import { describe, expect, it } from "vitest";

import { boxEnvironmentAllows } from "./env.ts";
import { probeRunAsNodeEnv } from "./self-check.ts";

describe("probeRunAsNodeEnv", () => {
  it("returns nothing outside Electron", () => {
    expect(probeRunAsNodeEnv()).toEqual({});
  });

  it("sets ELECTRON_RUN_AS_NODE under an Electron host, before any probe side effect", () => {
    const versions = process.versions;
    Object.defineProperty(process, "versions", { value: { ...versions, electron: "37.2.0" }, configurable: true });
    try {
      expect(probeRunAsNodeEnv()).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    } finally {
      Object.defineProperty(process, "versions", { value: versions, configurable: true });
    }
  });

  it("the box environment allow-list passes the name through", () => {
    expect(boxEnvironmentAllows("ELECTRON_RUN_AS_NODE")).toBe(true);
  });
});
