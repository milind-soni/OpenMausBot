import { describe, expect, it } from "vitest";

import { ANDROID_PLATFORM_TOOLS, ANDROID_PLATFORM_TOOLS_VERSION, pinForPlatform, sha256, verifyArchive } from "./android-platform-tools.mjs";

describe("Android Platform Tools pins", () => {
  it("pins a versioned archive with its own digest for every supported platform", () => {
    expect(Object.keys(ANDROID_PLATFORM_TOOLS).sort()).toEqual(["darwin", "linux", "win32"]);
    for (const [platform, pin] of Object.entries(ANDROID_PLATFORM_TOOLS)) {
      expect(pin.url).toContain(`platform-tools_r${ANDROID_PLATFORM_TOOLS_VERSION}-`);
      expect(pin.url).not.toContain("latest");
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pinForPlatform(platform)).toBe(pin);
    }
  });

  it("answers nothing for a platform Google does not build for", () => {
    expect(pinForPlatform("aix")).toBeNull();
    expect(pinForPlatform("__proto__")).toBeNull();
  });

  it("refuses bytes that are not the pinned archive", () => {
    const pin = ANDROID_PLATFORM_TOOLS.linux;
    expect(() => verifyArchive(Buffer.from("not the archive"), pin)).toThrow(/not the pinned one/);
  });

  it("accepts the bytes its digest names", () => {
    const bytes = Buffer.from("payload");
    expect(verifyArchive(bytes, { sha256: sha256(bytes) })).toBe(sha256(bytes));
  });
});