import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { extensionInput, type ExtensionsOptions, extensionPage, installedExtensions, pinExtension, pinnedExtensions } from "./extensions.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const D = "d".repeat(32);

/** Chrome's own record of the profile's extensions, as Default/Preferences (or Secure Preferences) keeps it. */
function register(dir: string, settings: Record<string, Record<string, unknown>>, file = "Preferences"): void {
  mkdirSync(join(dir, "Default"), { recursive: true });
  writeFileSync(join(dir, "Default", file), JSON.stringify({ extensions: { settings } }));
}

/** A profile with these extension folders. Chrome runs the last version of each from Default/Extensions, unless
 * `settings` says what Chrome has registered instead. */
function profile(extensions: Record<string, Record<string, Record<string, unknown>>>, files: Record<string, Buffer> = {}, settings?: Record<string, Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-extensions-"));
  folders.push(dir);
  const enabled: Record<string, Record<string, unknown>> = {};
  for (const [id, versions] of Object.entries(extensions)) {
    for (const [version, manifest] of Object.entries(versions)) {
      const root = join(dir, "Default", "Extensions", id, version);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
      enabled[id] = { location: 1, path: `${id}/${version}`, disable_reasons: [] };
    }
  }
  register(dir, settings ?? enabled);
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

  it("lists the extensions of a profile given by a relative path", () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    expect(installedExtensions(relative(process.cwd(), dir)).map(({ name }) => name)).toEqual(["Vault"]);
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

  it("leaves the icons out when asked, and keeps the rest", () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html", icons: { 32: "i.png" } } } }, { [`Default/Extensions/${A}/1.0/i.png`]: PNG });
    expect(installedExtensions(dir)).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html`, icon: data(PNG) }]);
    expect(installedExtensions(dir, { icons: false })).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html` }]);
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
    pinExtension(dir, A, true);
    expect(readFileSync(join(dir, "omb-pinned-extensions.json"), "utf8")).toBe("not json");
  });

  it.skipIf(process.platform === "win32")("reads no icon through a link out of the folder, and no icon that is not a regular file", () => {
    const outside = mkdtempSync(join(tmpdir(), "omb-outside-"));
    folders.push(outside);
    writeFileSync(join(outside, "secret.png"), PNG);
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html", icons: { 16: "pipe.png", 32: "link.png" } } } });
    const root = join(dir, "Default", "Extensions", A, "1.0");
    symlinkSync(join(outside, "secret.png"), join(root, "link.png"));
    execFileSync("mkfifo", [join(root, "pipe.png")]);
    expect(installedExtensions(dir)).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html` }]);
  });

  it.skipIf(process.platform === "win32")("does not wait on a manifest or locale file that is a pipe", () => {
    const dir = profile({
      [A]: { "1.0": { name: "Pipe" } },
      [B]: { "1.0": { name: "__MSG_appName__", default_locale: "en", options_page: "o.html" } },
    });
    const root = (id: string) => join(dir, "Default", "Extensions", id, "1.0");
    rmSync(join(root(A), "manifest.json"));
    execFileSync("mkfifo", [join(root(A), "manifest.json")]);
    mkdirSync(join(root(B), "_locales", "en"), { recursive: true });
    execFileSync("mkfifo", [join(root(B), "_locales", "en", "messages.json")]);
    expect(installedExtensions(dir)).toEqual([{ id: B, name: B, url: `chrome-extension://${B}/o.html` }]);
  });

  it("lists only what Chrome has installed and enabled, from the folder Chrome runs it from", () => {
    const E = "e".repeat(32);
    const F = "f".repeat(32);
    const G = "g".repeat(32);
    const H = "h".repeat(32);
    const unpacked = mkdtempSync(join(tmpdir(), "omb-unpacked-"));
    folders.push(unpacked);
    writeFileSync(join(unpacked, "manifest.json"), JSON.stringify({ name: "Unpacked", action: { default_popup: "p.html" } }));
    const page = { options_page: "o.html" };
    const dir = profile({
      [A]: { "1.0": { name: "Old", ...page }, "2.0": { name: "Loaded", ...page } },
      [B]: { "1.0": { name: "Turned off", ...page } },
      [C]: { "1.0": { name: "Old Chrome, off", ...page } },
      [D]: { "1.0": { name: "Left-over folder", ...page } },
      [E]: { "1.0": { name: "Blocked", ...page } },
      [F]: { "1.0": { name: "Chrome's own", ...page } },
      [G]: { "1.0": { name: "Escapes", ...page } },
    }, {}, {
      [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [] },
      [B]: { location: 1, path: `${B}/1.0`, disable_reasons: [1] },
      [C]: { location: 1, path: `${C}/1.0`, state: 0, disable_reasons: 0 },
      [E]: { location: 1, path: `${E}/1.0`, blacklist_state: 1 },
      [F]: { location: 5, path: `${F}/1.0`, disable_reasons: [] },
      [G]: { location: 1, path: `${A}/2.0`, disable_reasons: [] },
      [H]: { location: 8, path: unpacked, disable_reasons: [] },
    });
    expect(installedExtensions(dir)).toEqual([
      { id: A, name: "Old", url: `chrome-extension://${A}/o.html` },
      { id: H, name: "Unpacked", url: `chrome-extension://${H}/p.html`, popup: `chrome-extension://${H}/p.html` },
    ]);
  });

  it("reads Chrome's record from Secure Preferences too, and lists nothing without a record", () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } }, {}, {});
    expect(installedExtensions(dir)).toEqual([]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [] } }, "Secure Preferences");
    expect(installedExtensions(dir).map(({ name }) => name)).toEqual(["Vault"]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [1] } }, "Secure Preferences");
    expect(installedExtensions(dir)).toEqual([]);
  });

  it("keeps a pin of an extension Chrome no longer runs, but does not show it until Chrome runs it again", () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    pinExtension(dir, A, true);
    expect(installedExtensions(dir)).toEqual([expect.objectContaining({ id: A, pinned: true })]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [1] } });
    expect(installedExtensions(dir)).toEqual([]);
    expect(pinnedExtensions(dir)).toEqual([A]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [] } });
    expect(installedExtensions(dir)).toEqual([expect.objectContaining({ id: A, pinned: true })]);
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

describe("extension inputs", () => {
  const page = `chrome-extension://${A}/o.html`;
  const popup = `chrome-extension://${A}/p.html`;
  const icon = "data:image/png;base64,AA==";

  /** A host that logs each list it builds (with or without icons) and each pin, in order. */
  function fake() {
    const events: string[] = [];
    const opened: string[] = [];
    const tab = { navigate: async (url: string) => { opened.push(url); return { url, status: null }; } };
    const host = {
      extensions: ({ icons = true }: ExtensionsOptions = {}) => {
        events.push(icons ? "list with icons" : "list");
        return [{ id: A, name: "Vault", url: page, popup, ...(icons ? { icon } : {}) }];
      },
      pinExtension: (id: string, pinned: boolean) => { events.push(`pin ${id === A} ${pinned}`); },
      openTab: async () => ({ page: tab }),
    };
    const pushed: unknown[] = [];
    const viewer = { options: { person: "p" }, push: (output: unknown) => { pushed.push(output); } };
    return { events, opened, tab, host, pushed, viewer };
  }

  it("finds the extension to open without reading any icon", async () => {
    const { events, opened, tab, host, viewer } = fake();
    await extensionInput({ type: "openExtension", id: A }, host, viewer, tab);
    await extensionInput({ type: "openExtension", id: A, popup: true }, host, viewer, tab);
    expect(events).toEqual(["list", "list"]);
    expect(opened).toEqual([page, popup]);
  });

  it("reads the icons once on a pin change, after the pin is saved", async () => {
    const { events, tab, host, pushed, viewer } = fake();
    await extensionInput({ type: "pinExtension", id: A, pinned: true }, host, viewer, tab);
    expect(events).toEqual(["list", "pin true true", "list with icons"]);
    expect(pushed).toEqual([{ type: "extensions", extensions: [{ id: A, name: "Vault", url: page, popup, icon }] }]);
  });

  it("still sends the icons with the list", async () => {
    const { events, tab, host, pushed, viewer } = fake();
    await extensionInput({ type: "extensions" }, host, viewer, tab);
    expect(events).toEqual(["list with icons"]);
    expect(pushed).toEqual([{ type: "extensions", extensions: [{ id: A, name: "Vault", url: page, popup, icon }] }]);
  });
});
