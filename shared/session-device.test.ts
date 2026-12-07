import { describe, expect, it } from "vitest";
import {
  deviceKindFromUserAgent,
  inferSessionDeviceKind,
  kindFromLabel,
  normalizeClientPlatform,
  resolveSessionDeviceKind,
} from "./session-device.ts";

describe("session device kind", () => {
  it("reads an explicit platform at pairing", () => {
    expect(inferSessionDeviceKind({ label: "22081212UG", platform: "android" })).toBe("phone");
    expect(inferSessionDeviceKind({ label: "Office-PC", platform: "win32" })).toBe("laptop");
    expect(inferSessionDeviceKind({ label: "Custom-Desktop", platform: "darwin" })).toBe("desktop");
  });

  it("ignores unknown platform strings", () => {
    expect(normalizeClientPlatform("web")).toBeUndefined();
    expect(inferSessionDeviceKind({ label: "Pixel 9", platform: normalizeClientPlatform("mobile") })).toBe("phone");
  });

  it("classifies browser sign-in from the user agent", () => {
    expect(inferSessionDeviceKind({ browser: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", label: "", fallbackLabel: "Safari on iPhone" })).toBe("phone");
    expect(inferSessionDeviceKind({ browser: true, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", label: "", fallbackLabel: "Safari on Mac" })).toBe("laptop");
  });

  it("falls back on labels only when nothing else says", () => {
    expect(kindFromLabel("22081212UG")).toBe("phone");
    expect(kindFromLabel("Custom-Desktop")).toBe("desktop");
    expect(kindFromLabel("Office-PC")).toBe("laptop");
    expect(deviceKindFromUserAgent("okhttp/4.12.0")).toBeUndefined();
    expect(inferSessionDeviceKind({ userAgent: "okhttp/4.12.0", label: "22081212UG" })).toBe("phone");
    expect(resolveSessionDeviceKind("phone", "Office-PC")).toBe("phone");
    expect(resolveSessionDeviceKind(undefined, "22081212UG")).toBe("phone");
  });
});