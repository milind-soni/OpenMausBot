// Google's Android Platform Tools, pinned the way prepare-cloudflared.mjs pins its downloads: a versioned archive and the
// SHA-256 of the bytes Google served. The `platform-tools-latest-*` alias that was fetched here is republished in place
// on every release, so what it serves cannot be verified after the fact. These digests were taken from 37.0.3 archives
// whose SHA-1 matched Google's published checksums in repository2-3.xml.
import { createHash } from "node:crypto";

export const ANDROID_PLATFORM_TOOLS_VERSION = "37.0.3";

export const ANDROID_PLATFORM_TOOLS = Object.freeze({
  darwin: Object.freeze({
    url: "https://dl.google.com/android/repository/platform-tools_r37.0.3-darwin.zip",
    sha256: "df21339b9371fef9b19264404338dc686f59a88a1dce634b963da344909001d6",
  }),
  linux: Object.freeze({
    url: "https://dl.google.com/android/repository/platform-tools_r37.0.3-linux.zip",
    sha256: "214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1",
  }),
  win32: Object.freeze({
    url: "https://dl.google.com/android/repository/platform-tools_r37.0.3-win.zip",
    sha256: "89d108360a3bf2924d3bea837239edaccc22fd6ff5befd3787c4348a9fe4f09d",
  }),
});

export function pinForPlatform(platform) {
  return Object.hasOwn(ANDROID_PLATFORM_TOOLS, platform) ? ANDROID_PLATFORM_TOOLS[platform] : null;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyArchive(bytes, pin) {
  const digest = sha256(bytes);
  if (digest !== pin.sha256) {
    throw new Error(`the Android Platform Tools archive is not the pinned one: expected ${pin.sha256}, got ${digest}`);
  }
  return digest;
}