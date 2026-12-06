import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { extensionPage, installedExtensions, pinExtension, pinnedExtensions } from "./extensions.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const D = "d".repeat(32);

function profile(extensions: Record<string, Record<string, Record<string, unknown>>>, files: Record<string, Buffer> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-extensions-"));
  folders.push(dir);
  for (const [id, versions] of Object.entries(extensions)) {
    for (const [version, manifest] of Object.entries(versions)) {
      const root = join(dir, "Default", "Extensions", id, version);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
    }
  }
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  return dir;
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const data = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;

describe("installed extensions", () => {
  it("lists each extension's options page, else its popup, by name", () => {
    const dir = profile({
      [A]: { "2.0": { name: "Zeta", options_page: "/settings/index.html", action: { default_popup: "popup.html" } } },
      [B]: { "1.0": { name: "Alpha", action: { default_popup: "popup.html" } } },
      [C]: { "1.0": { name: "Background only", background: { service_worker: "sw.js" } } },
      [D]: { "1.0": { name: "Elsewhere", options_page: "https://example.com/options" } },
      "not-an-id": { "1.0": { name: "Odd", options_page: "o.html" } },
    });
    expect(installedExtensions(dir)).toEqual([
      { id: B, name: "Alpha", url: `chrome-extension://${B}/popup.html`, popup: `chrome-extension://${B}/popup.html` },
      { id: A, name: "Zeta", url: `chrome-extension://${A}/settings/index.html`, popup: `chrome-extension://${A}/popup.html` },
    ]);
  });

  it("keeps the page inside its own extension", () => {
    const dir = profile({ [A]: { "1.0": { name: "Escape", options_page: "//" + B + "/x.html" } }, [B]: { "1.0": { name: "Up", options_page: "../../" + "x.html" } } });
    expect(installedExtensions(dir).map((extension) => new URL(extension.url).hostname)).toEqual([B]);
  });

  it("gives each extension its toolbar popup and the icon closest to 32 px from its own folder", () => {
    const icon16 = Buffer.concat([PNG, Buffer.from("16")]);
    const icon32 = Buffer.concat([PNG, Buffer.from("32")]);
    const dir = profile({
      [A]: { "1.0": { name: "Vault", options_page: "options.html", action: { default_popup: "popup.html", default_icon: { 16: "i/16.png", 32: "i/32.png", 128: "i/128.png" } } } },
      [B]: { "1.0": { name: "Notes", options_page: "options.html", icons: { 48: "../../../../secret.png", 16: "icon.svg" } } },
      [C]: { "1.0": { name: "Huge", action: { default_popup: "p.html", default_icon: "big.png" } } },
    }, {
      [`Default/Extensions/${A}/1.0/i/16.png`]: icon16,
      [`Default/Extensions/${A}/1.0/i/32.png`]: icon32,
      [`Default/Extensions/${A}/1.0/i/128.png`]: Buffer.concat([PNG, Buffer.alloc(40 * 1024)]),
      [`Default/Extensions/${B}/1.0/icon.svg`]: Buffer.from("<svg/>"),
      ["secret.png"]: PNG,
      [`Default/Extensions/${C}/1.0/big.png`]: Buffer.concat([PNG, Buffer.alloc(40 * 1024)]),
    });
    expect(installedExtensions(dir)).toEqual([
      { id: C, name: "Huge", url: `chrome-extension://${C}/p.html`, popup: `chrome-extension://${C}/p.html` },
      { id: B, name: "Notes", url: `chrome-extension://${B}/options.html` },
      { id: A, name: "Vault", url: `chrome-extension://${A}/options.html`, popup: `chrome-extension://${A}/popup.html`, icon: data(icon32) },
    ]);
  });

  it("keeps the person's pins in the profile folder, and reads only well-formed ids", () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } }, [B]: { "1.0": { name: "Notes", options_page: "o.html" } } });
    pinExtension(dir, B, true);
    pinExtension(dir, A, true);
    pinExtension(dir, B, true);
    pinExtension(dir, "not-an-id", true);
    expect(pinnedExtensions(dir)).toEqual([A, B]);
    pinExtension(dir, A, false);
    expect(installedExtensions(dir).map(({ id, pinned }) => ({ id, pinned }))).toEqual([{ id: B, pinned: true }, { id: A, pinned: undefined }]);
    writeFileSync(join(dir, "omb-pinned-extensions.json"), JSON.stringify({ pinned: [A, 7, "x", A] }));
    expect(pinnedExtensions(dir)).toEqual([A]);
    writeFileSync(join(dir, "omb-pinned-extensions.json"), "not json");
    expect(pinnedExtensions(dir)).toEqual([]);
  });

  it("is empty for a profile with no extensions", () => {
    expect(installedExtensions(join(tmpdir(), "omb-no-such-profile"))).toEqual([]);
  });

  it("accepts only a chrome-extension:// page of a well-formed id", () => {
    expect(extensionPage(`chrome-extension://${A}/options.html`)).toBe(true);
    expect(extensionPage("chrome://settings")).toBe(false);
    expect(extensionPage("chrome-extension://short/options.html")).toBe(false);
    expect(extensionPage("https://example.com/")).toBe(false);
  });
});
