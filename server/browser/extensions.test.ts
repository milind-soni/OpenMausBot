import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import fs from "node:fs/promises";
import { ProfileControl } from "./control.ts";
import { SessionControl } from "./session-control.ts";
import { afterAll, describe, expect, it, vi } from "vitest";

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
  it("leaves the event loop free while a manifest read waits", async () => {
    const dir = profile({ [A]: { "1": { name: "Vault", options_page: "o.html" } } });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      await gate;
      return open(...args);
    });
    try {
      const listing = installedExtensions(dir);
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      resume();
      expect(await listing).toHaveLength(1);
    } finally {
      resume();
      spy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("rejects an icon directory replaced with an outside link at open", async () => {
    const dir = profile({ [A]: { "1": { name: "Vault", options_page: "o.html", icons: { 32: "icons/i.png" } } } },
      { [`Default/Extensions/${A}/1/icons/i.png`]: PNG, "outside/i.png": PNG });
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, ...args) => {
      if (String(path).endsWith("i.png")) {
        const icons = join(dir, "Default", "Extensions", A, "1", "icons");
        rmSync(icons, { recursive: true });
        symlinkSync(join(dir, "outside"), icons);
      }
      return open(path, ...args);
    });
    try {
      expect((await installedExtensions(dir))[0]?.icon).toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("lists each extension's options page, else its popup, by name", async () => {
    const dir = profile({
      [A]: { "2.0": { name: "Zeta", options_page: "/settings/index.html", action: { default_popup: "popup.html" } } },
      [B]: { "1.0": { name: "Alpha", action: { default_popup: "popup.html" } } },
      [C]: { "1.0": { name: "Background only", background: { service_worker: "sw.js" } } },
      [D]: { "1.0": { name: "Elsewhere", options_page: "https://example.com/options" } },
      "not-an-id": { "1.0": { name: "Odd", options_page: "o.html" } },
    });
    expect(await installedExtensions(dir)).toEqual([
      { id: B, name: "Alpha", url: `chrome-extension://${B}/popup.html`, popup: `chrome-extension://${B}/popup.html` },
      { id: A, name: "Zeta", url: `chrome-extension://${A}/settings/index.html`, popup: `chrome-extension://${A}/popup.html` },
    ]);
  });

  it("lists the extensions of a profile given by a relative path", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    expect((await installedExtensions(relative(process.cwd(), dir))).map(({ name }) => name)).toEqual(["Vault"]);
  });

  it("keeps the page inside its own extension", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Escape", options_page: "//" + B + "/x.html" } }, [B]: { "1.0": { name: "Up", options_page: "../../" + "x.html" } } });
    expect((await installedExtensions(dir)).map((extension) => new URL(extension.url).hostname)).toEqual([B]);
  });

  it("gives each extension its toolbar popup and the icon closest to 32 px from its own folder", async () => {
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
    expect(await installedExtensions(dir)).toEqual([
      { id: C, name: "Huge", url: `chrome-extension://${C}/p.html`, popup: `chrome-extension://${C}/p.html` },
      { id: B, name: "Notes", url: `chrome-extension://${B}/options.html` },
      { id: A, name: "Vault", url: `chrome-extension://${A}/options.html`, popup: `chrome-extension://${A}/popup.html`, icon: data(icon32) },
    ]);
  });

  it("leaves the icons out when asked, and keeps the rest", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html", icons: { 32: "i.png" } } } }, { [`Default/Extensions/${A}/1.0/i.png`]: PNG });
    expect(await installedExtensions(dir)).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html`, icon: data(PNG) }]);
    expect(await installedExtensions(dir, { icons: false })).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html` }]);
  });

  it("keeps the person's pins in the profile folder, and reads only well-formed ids", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } }, [B]: { "1.0": { name: "Notes", options_page: "o.html" } } });
    await pinExtension(dir, B, true);
    await pinExtension(dir, A, true);
    await pinExtension(dir, B, true);
    await pinExtension(dir, "not-an-id", true);
    expect(await pinnedExtensions(dir)).toEqual([A, B]);
    await pinExtension(dir, A, false);
    expect((await installedExtensions(dir)).map(({ id, pinned }) => ({ id, pinned }))).toEqual([{ id: B, pinned: true }, { id: A, pinned: undefined }]);
    writeFileSync(join(dir, "omb-pinned-extensions.json"), JSON.stringify({ pinned: [A, 7, "x", A] }));
    expect(await pinnedExtensions(dir)).toEqual([A]);
    writeFileSync(join(dir, "omb-pinned-extensions.json"), "not json");
    expect(await pinnedExtensions(dir)).toEqual([]);
    await pinExtension(dir, A, true);
    expect(readFileSync(join(dir, "omb-pinned-extensions.json"), "utf8")).toBe("not json");
  });

  it.skipIf(process.platform === "win32")("reads no icon through a link out of the folder, and no icon that is not a regular file", async () => {
    const outside = mkdtempSync(join(tmpdir(), "omb-outside-"));
    folders.push(outside);
    writeFileSync(join(outside, "secret.png"), PNG);
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html", icons: { 16: "pipe.png", 32: "link.png" } } } });
    const root = join(dir, "Default", "Extensions", A, "1.0");
    symlinkSync(join(outside, "secret.png"), join(root, "link.png"));
    execFileSync("mkfifo", [join(root, "pipe.png")]);
    expect(await installedExtensions(dir)).toEqual([{ id: A, name: "Vault", url: `chrome-extension://${A}/o.html` }]);
  });

  it.skipIf(process.platform === "win32")("does not wait on a manifest or locale file that is a pipe", async () => {
    const dir = profile({
      [A]: { "1.0": { name: "Pipe" } },
      [B]: { "1.0": { name: "__MSG_appName__", default_locale: "en", options_page: "o.html" } },
    });
    const root = (id: string) => join(dir, "Default", "Extensions", id, "1.0");
    rmSync(join(root(A), "manifest.json"));
    execFileSync("mkfifo", [join(root(A), "manifest.json")]);
    mkdirSync(join(root(B), "_locales", "en"), { recursive: true });
    execFileSync("mkfifo", [join(root(B), "_locales", "en", "messages.json")]);
    expect(await installedExtensions(dir)).toEqual([{ id: B, name: B, url: `chrome-extension://${B}/o.html` }]);
  });

  it.skipIf(process.platform === "win32")("ignores a locale directory linked outside the installed extension", async () => {
    const dir = profile({ [B]: { "1.0": { name: "__MSG_appName__", default_locale: "en", options_page: "o.html" } } });
    const root = join(dir, "Default", "Extensions", B, "1.0");
    const outside = join(dir, "other");
    mkdirSync(outside);
    mkdirSync(join(root, "_locales"));
    writeFileSync(join(outside, "messages.json"), JSON.stringify({ appName: { message: "unrelated" } }));
    symlinkSync(outside, join(root, "_locales", "en"));
    expect(await installedExtensions(dir)).toEqual([{ id: B, name: B, url: `chrome-extension://${B}/o.html` }]);
  });

  it("lists only what Chrome has installed and enabled, from the folder Chrome runs it from", async () => {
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
    expect(await installedExtensions(dir)).toEqual([
      { id: A, name: "Old", url: `chrome-extension://${A}/o.html` },
      { id: H, name: "Unpacked", url: `chrome-extension://${H}/p.html`, popup: `chrome-extension://${H}/p.html` },
    ]);
  });

  it("reads Chrome's record from Secure Preferences too, and lists nothing without a record", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } }, {}, {});
    expect(await installedExtensions(dir)).toEqual([]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [] } }, "Secure Preferences");
    expect((await installedExtensions(dir)).map(({ name }) => name)).toEqual(["Vault"]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [1] } }, "Secure Preferences");
    expect(await installedExtensions(dir)).toEqual([]);
  });

  it("keeps a pin of an extension Chrome no longer runs, but does not show it until Chrome runs it again", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    await pinExtension(dir, A, true);
    expect(await installedExtensions(dir)).toEqual([expect.objectContaining({ id: A, pinned: true })]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [1] } });
    expect(await installedExtensions(dir)).toEqual([]);
    expect(await pinnedExtensions(dir)).toEqual([A]);
    register(dir, { [A]: { location: 1, path: `${A}/1.0`, disable_reasons: [] } });
    expect(await installedExtensions(dir)).toEqual([expect.objectContaining({ id: A, pinned: true })]);
  });

  it("is empty for a profile with no extensions", async () => {
    expect(await installedExtensions(join(tmpdir(), "omb-no-such-profile"))).toEqual([]);
  });

  it("accepts only a chrome-extension:// page of a well-formed id", async () => {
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
  async function fake() {
    const events: string[] = [];
    const opened: string[] = [];
    const tab = { navigate: async (url: string) => { opened.push(url); return { url, status: null }; } };
    const destination = { page: tab, control: new SessionControl(null) };
    const control = new ProfileControl(() => [destination]);
    await control.take("p");
    const host = {
      control,
      extensions: async ({ icons = true }: ExtensionsOptions = {}) => {
        events.push(icons ? "list with icons" : "list");
        return [{ id: A, name: "Vault", url: page, popup, ...(icons ? { icon } : {}) }];
      },
      pinExtension: async (id: string, pinned: boolean) => { events.push(`pin ${id === A} ${pinned}`); },
      openTab: async () => destination,
    };
    const pushed: unknown[] = [];
    const viewer = { options: { person: "p" }, push: (output: unknown) => { pushed.push(output); } };
    return { events, opened, tab: destination, host, pushed, viewer, destination };
  }

  it("drops a list when the active viewer changes during the read", async () => {
    const { host, viewer, tab, pushed } = await fake();
    let current = true;
    const listing = extensionInput({ type: "extensions" }, host, viewer, tab, () => current);
    current = false;
    await listing;
    expect(pushed).toEqual([]);
  });

  it("drains a pin write before hand-back and sends no late list", async () => {
    const { host, viewer, tab, pushed, events } = await fake();
    let resume!: () => void;
    host.pinExtension = () => new Promise<void>((resolve) => { resume = () => { events.push("saved"); resolve(); }; });
    const pin = extensionInput({ type: "pinExtension", id: A, pinned: true }, host, viewer, tab, () => host.control.canControl("p"));
    await vi.waitFor(() => expect(resume).toBeDefined());
    const release = host.control.release("p", async () => { events.push("released"); return true; });
    resume();
    await Promise.all([pin, release]);
    expect(events).toEqual(["list", "saved", "released"]);
    expect(pushed).toEqual([]);
  });

  it("drops a pin write that outlasts the hand-back drain", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    const destination = { page: { navigate: async (url: string) => ({ url, status: null }) }, control: new SessionControl(null) };
    const control = new ProfileControl(() => [destination], { takeoverMs: 20 });
    await control.take("p");
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const write = fs.writeFile;
    const held = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => { await gate; return write(...args); });
    try {
      const host = {
        control,
        extensions: async () => [{ id: A, name: "Vault", url: page }],
        pinExtension: (id: string, pinned: boolean, allowed?: () => boolean) => pinExtension(dir, id, pinned, allowed),
        openTab: async () => destination,
      };
      const viewer = { options: { person: "p" }, push: () => {} };
      const pin = extensionInput({ type: "pinExtension", id: A, pinned: true }, host, viewer, destination, () => control.canControl("p"));
      await vi.waitFor(() => expect(held).toHaveBeenCalled());
      // The drain gives up while the write is held, and the browser is let go uncertain.
      await control.release("p", async () => true);
      expect(control.canControl("p")).toBe(false);
      resume();
      await pin;
    } finally {
      held.mockRestore();
    }
    expect(await pinnedExtensions(dir)).toEqual([]);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("does not replace the pin file after a hand-back that gave up on the write", async () => {
    const dir = profile({ [A]: { "1.0": { name: "Vault", options_page: "o.html" } } });
    const destination = { page: { navigate: async (url: string) => ({ url, status: null }) }, control: new SessionControl(null) };
    const control = new ProfileControl(() => [destination], { takeoverMs: 20 });
    await control.take("p");
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const rename = fs.rename;
    const held = vi.spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => { await gate; return rename(...args); });
    let afterHandBack: string[];
    try {
      const host = {
        control,
        extensions: async () => [{ id: A, name: "Vault", url: page }],
        pinExtension: (id: string, pinned: boolean, allowed?: () => boolean) => pinExtension(dir, id, pinned, allowed),
        openTab: async () => destination,
      };
      const viewer = { options: { person: "p" }, push: () => {} };
      let settled = false;
      const pin = extensionInput({ type: "pinExtension", id: A, pinned: true }, host, viewer, destination, () => control.canControl("p")).finally(() => { settled = true; });
      // Hand back once the write has passed its last check: it is then either done or held in the rename.
      await vi.waitFor(() => expect(settled || held.mock.calls.length > 0).toBe(true));
      await control.release("p", async () => true);
      afterHandBack = await pinnedExtensions(dir);
      resume();
      await pin;
    } finally {
      held.mockRestore();
    }
    // An awaited rename held past the drain timeout would change the pins after hand-back.
    expect(await pinnedExtensions(dir)).toEqual(afterHandBack);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("queues the popup behind work on the destination tab", async () => {
    const { host, viewer, tab, opened, destination } = await fake();
    const queued = vi.spyOn(destination.control, "human");
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const work = destination.control.system(() => gate);
    const opening = extensionInput({ type: "openExtension", id: A, popup: true }, host, viewer, tab, () => host.control.canControl("p"));
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());
      expect(opened).toEqual([]);
    } finally {
      resume();
      await work;
    }
    await opening;
    expect(opened).toEqual([popup]);
  });

  it("refuses navigation if control ends while the popup opens", async () => {
    const { host, viewer, tab, opened, destination } = await fake();
    host.openTab = async () => {
      await host.control.release("p", async () => true);
      return destination;
    };
    await expect(extensionInput({ type: "openExtension", id: A, popup: true }, host, viewer, tab, () => host.control.canControl("p"))).rejects.toThrow("Take control");
    expect(opened).toEqual([]);
  });

  it("does not give a late tab to the viewer who is handing back control", async () => {
    const { host } = await fake();
    const late = { control: new SessionControl(null) };
    await host.control.release("p", async () => {
      host.control.adopt(late);
      return true;
    });
    expect(late.control.controller).toBeNull();
  });

  it("finds the extension to open without reading any icon", async () => {
    const { events, opened, tab, host, viewer } = await fake();
    await extensionInput({ type: "openExtension", id: A }, host, viewer, tab, () => host.control.canControl("p"));
    await extensionInput({ type: "openExtension", id: A, popup: true }, host, viewer, tab, () => host.control.canControl("p"));
    expect(events).toEqual(["list", "list"]);
    expect(opened).toEqual([page, popup]);
  });

  it("reads the icons once on a pin change, after the pin is saved", async () => {
    const { events, tab, host, pushed, viewer } = await fake();
    await extensionInput({ type: "pinExtension", id: A, pinned: true }, host, viewer, tab, () => host.control.canControl("p"));
    expect(events).toEqual(["list", "pin true true", "list with icons"]);
    expect(pushed).toEqual([{ type: "extensions", extensions: [{ id: A, name: "Vault", url: page, popup, icon }] }]);
  });

  it("still sends the icons with the list", async () => {
    const { events, tab, host, pushed, viewer } = await fake();
    await extensionInput({ type: "extensions" }, host, viewer, tab, () => host.control.canControl("p"));
    expect(events).toEqual(["list with icons"]);
    expect(pushed).toEqual([{ type: "extensions", extensions: [{ id: A, name: "Vault", url: page, popup, icon }] }]);
  });
});
