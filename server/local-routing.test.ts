import { describe, expect, it } from "vitest";
import { localComputerAllowed, newBotWorksOn, shouldMountLocalComputer, stickyLocalBlockedByApproval } from "./local-routing.ts";

describe("local computer routing", () => {
  it("lets an engine without approval requests control this computer only at Full access", () => {
    expect(localComputerAllowed("full-access", "full")).toBe(true);
    expect(localComputerAllowed("full-access", "auto")).toBe(false);
    expect(localComputerAllowed("full-access", "ask")).toBe(false);
    expect(localComputerAllowed(true, "ask")).toBe(true);
    expect(localComputerAllowed(false, "full")).toBe(false);
    expect(localComputerAllowed(undefined, "full")).toBe(false);
  });

  it("soft-skips sticky This computer when a Full-access-only engine is below Full", () => {
    expect(stickyLocalBlockedByApproval("full-access", "ask")).toBe(true);
    expect(stickyLocalBlockedByApproval("full-access", "auto")).toBe(true);
    expect(stickyLocalBlockedByApproval("full-access", "full")).toBe(false);
    expect(stickyLocalBlockedByApproval(true, "ask")).toBe(false);
    expect(stickyLocalBlockedByApproval(false, "ask")).toBe(false);
  });

  it("still fails an explicit This computer pin below Full on a Full-access-only engine", () => {
    expect(stickyLocalBlockedByApproval("full-access", "ask", "pin")).toBe(false);
    expect(stickyLocalBlockedByApproval("full-access", "ask", "auto-pin")).toBe(false);
    expect(stickyLocalBlockedByApproval("full-access", "ask", "works-on")).toBe(true);
  });

  it("never lets Linux Auto fall back to the user's desktop", () => {
    expect(
      shouldMountLocalComputer({
        requested: undefined,
        hostPlatform: "linux",
        providerSupportsLocal: true,
      }),
    ).toBe(false);
  });

  it("requires an explicit local selection and an approval-capable provider on Linux", () => {
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "linux",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "linux",
        providerSupportsLocal: false,
      }),
    ).toBe(false);
  });

  it("preserves the established macOS Auto fallback", () => {
    expect(
      shouldMountLocalComputer({
        requested: undefined,
        hostPlatform: "darwin",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
  });

  it("never mounts the local desktop for explicit cloud/off or on an unsupported host", () => {
    for (const requested of ["cloud", "off"] as const) {
      expect(
        shouldMountLocalComputer({
          requested,
          hostPlatform: "darwin",
          providerSupportsLocal: true,
        }),
      ).toBe(false);
    }
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "freebsd",
        providerSupportsLocal: true,
      }),
    ).toBe(false);
  });

  it("treats Windows like macOS: explicit selection and Auto both mount", () => {
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "win32",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
    expect(
      shouldMountLocalComputer({
        requested: undefined,
        hostPlatform: "win32",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "win32",
        providerSupportsLocal: false,
      }),
    ).toBe(false);
  });
});

describe("where a new bot works when nothing names a place", () => {
  it("is This computer on the desktop app on a Mac or a Windows PC, with a model that can use it", () => {
    expect(newBotWorksOn({ desktopApp: true, platform: "win32", providerSupportsLocal: true })).toBe("local");
    expect(newBotWorksOn({ desktopApp: true, platform: "darwin", providerSupportsLocal: true })).toBe("local");
  });

  it("stays Auto on a server or Cloud, on Linux, and for a model that can't use this computer", () => {
    expect(newBotWorksOn({ desktopApp: false, platform: "win32", providerSupportsLocal: true })).toBeUndefined();
    expect(newBotWorksOn({ desktopApp: true, platform: "linux", providerSupportsLocal: true })).toBeUndefined();
    expect(newBotWorksOn({ desktopApp: true, platform: "darwin", providerSupportsLocal: false })).toBeUndefined();
  });
});
