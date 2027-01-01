import { describe, expect, it } from "vitest";

import {
  AVATAR_PICTURE_MAX_BYTES,
  avatarCropRadius,
  botAvatarPictureSchema,
  botAvatarProfile,
  botAvatarUrlFromStoredPath,
  botAvatarUrlSchema,
  clampAvatarFocus,
  clampAvatarZoom,
} from "../shared/bot-avatar.ts";

describe("bot avatar profile schema", () => {
  it("only accepts app-owned raster attachments", () => {
    expect(botAvatarUrlSchema.parse("/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp"))
      .toContain("/api/attachments/");
    for (const value of [
      "https://tracker.example/avatar.png",
      "/api/attachments/avatar.svg",
      "/api/attachments/../../config.json",
      "data:image/png;base64,abc",
    ]) {
      expect(botAvatarUrlSchema.safeParse(value).success).toBe(false);
    }
  });

  it("turns a saved attachment path into a safe serving URL", () => {
    expect(botAvatarUrlFromStoredPath("/tmp/attachments/abc-123.png"))
      .toBe("/api/attachments/abc-123.png");
    expect(botAvatarUrlFromStoredPath("C:\\data\\attachments\\abc-123.jpg"))
      .toBe("/api/attachments/abc-123.jpg");
    expect(botAvatarUrlFromStoredPath("/tmp/attachments/avatar.svg")).toBeNull();
  });

  it("clamps zoom to 1–3 and focus to the picture", () => {
    expect(clampAvatarZoom(2.226)).toBe(2.23);
    expect(clampAvatarZoom(8)).toBe(3);
    expect(clampAvatarZoom("wide")).toBe(1);
    expect(clampAvatarFocus(-0.2)).toBe(0);
    expect(clampAvatarFocus(1.4)).toBe(1);
    expect(clampAvatarFocus(undefined)).toBe(0.5);
  });

  it("uses the photo crop's radius and does not round a mascot", () => {
    expect(avatarCropRadius("circle")).toBe("50%");
    expect(avatarCropRadius("rounded")).toBe("22%");
    expect(avatarCropRadius("square")).toBe("0");
    expect(avatarCropRadius("mascot")).toBe("0");
  });

  it("falls back safely for malformed persisted data", () => {
    expect(botAvatarProfile({ avatarUrl: "https://example.test/pixel.png", avatarCrop: "round" }))
      .toEqual({ avatarCrop: "mascot" });
    expect(botAvatarProfile({ avatarUrl: "data:image/png;base64,iVBORw0KGgo=", avatarCrop: "circle" }))
      .toEqual({ avatarCrop: "circle" });
  });

  it("validates bounded raster data URLs only for display copies", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    expect(botAvatarPictureSchema.parse(png)).toBe(png);
    const maxData = Buffer.alloc(AVATAR_PICTURE_MAX_BYTES, 1).toString("base64");
    expect(botAvatarPictureSchema.safeParse(`data:image/jpeg;base64,${maxData}`).success).toBe(true);
    const overData = Buffer.alloc(AVATAR_PICTURE_MAX_BYTES + 1, 1).toString("base64");
    for (const bad of [
      `data:image/jpeg;base64,${overData}`,
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png;base64,abc",
      "https://tracker.example/avatar.png",
      "/api/attachments/abc.png",
    ]) {
      expect(botAvatarPictureSchema.safeParse(bad).success, bad.slice(0, 40)).toBe(false);
    }
    expect(botAvatarUrlSchema.safeParse(png).success).toBe(false);
  });
});
