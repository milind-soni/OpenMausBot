import { lstatSync, mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { MAX_UNTRACKED_FILE_BYTES } from "../checkpoints-excludes.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { mayReadPlainFolderAhead, type PlainFolderHost } from "./plain-folder.ts";

const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await removeTempDir(dir);
});

/** A home folder with two documents in `Clients/notes`; `check` asks about a folder in it as on Linux unless told otherwise. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "omb-plain-"));
  scratch.push(home);
  const folder = (...parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const clients = folder("Clients");
  writeFileSync(join(folder("Clients", "notes"), "a.txt"), "0123456789");
  writeFileSync(join(clients, "b.txt"), "0123456789");
  const check = (path: string, host: PlainFolderHost = {}, signal = new AbortController().signal) =>
    mayReadPlainFolderAhead(path, signal, { home, platform: "linux", env: {}, ...host });
  return { home, folder, clients, check };
}

describe("whether a chosen folder without a repository is read ahead", () => {
  it("is, for an ordinary folder in the home folder", async () => {
    const { check, clients, folder } = setup();
    expect(await check(clients)).toBe(true);
    expect(await check(folder("..notes")), "a name that begins like the way out").toBe(true);
  });

  it("is not, for the home folder, what holds it, a folder outside it, or a link that leads out", async () => {
    const { check, home } = setup(), other = setup();
    symlinkSync(other.clients, join(home, "link"), "junction");
    expect(await Promise.all([home, tmpdir(), other.clients, join(home, "link"), join(home, "gone")].map((path) => check(path)))).toEqual([false, false, false, false, false]);
  });

  it("is not, where sync apps and the system keep their files", async () => {
    const { check, folder, clients } = setup();
    expect(await check(folder("Library", "CloudStorage", "Drive"), { platform: "darwin", hasDataless: async () => false })).toBe(false);
    expect(await check(folder("AppData", "Roaming"), { platform: "win32" })).toBe(false);
    const work = folder("OneDrive - Work", "Clients");
    expect(await check(work, { env: { OneDriveCommercial: join(work, "..") }, platform: "win32" })).toBe(false);
    expect(await check(clients, { env: { OneDriveCommercial: folder("Clients", "OneDrive") }, platform: "win32" }), "a folder that holds one").toBe(false);
    expect(await check(clients, { platform: "darwin", hasDataless: async () => false })).toBe(true);
  });

  it("is not, with a cloud file that is not downloaded, or when that can't be found out", async () => {
    const { check, clients } = setup();
    expect(await check(clients, { platform: "darwin", hasDataless: async () => true })).toBe(false);
    expect(await check(clients, { platform: "darwin", hasDataless: async () => { throw new Error("find failed"); } })).toBe(false);
  });

  it.runIf(process.platform === "darwin")("finds no cloud file in a folder of ordinary ones", async () => {
    const { check, clients } = setup();
    expect(await check(clients, { platform: "darwin" })).toBe(true);
  });

  it("is not, on Windows, with a file that takes no space on the disk, unless it is small enough to be kept in its file record", async () => {
    const { check, clients } = setup();
    const withNothingOnDisk = (size: number): PlainFolderHost => ({ platform: "win32", lstat: async (path) => {
      const { dev, size: real, blocks } = lstatSync(path);
      return path.endsWith("b.txt") ? { dev, size, blocks: 0 } : { dev, size: real, blocks: Math.max(blocks, 1) };
    } });
    expect(await check(clients, withNothingOnDisk(4097))).toBe(false);
    expect(await check(clients, withNothingOnDisk(4096))).toBe(true);
  });

  it.runIf(process.platform === "win32")("is, on a real Windows disk, for ordinary files of any size", async () => {
    const { check, clients } = setup();
    for (const size of [10, 600, 3_000, 10_000]) writeFileSync(join(clients, `${size}.txt`), "x".repeat(size));
    expect(await check(clients, { platform: "win32" })).toBe(true);
  });

  it("is not, with another disk mounted inside it", async () => {
    const { check, clients, folder } = setup(), mounted = folder("Clients", "archive", "nas");
    const asked: string[] = [];
    const lstat: PlainFolderHost["lstat"] = async (path) => {
      asked.push(path);
      const { dev, size, blocks } = lstatSync(path);
      return { dev: path.endsWith("nas") ? dev + 1 : dev, size, blocks };
    };
    writeFileSync(join(mounted, "film.mov"), "0123456789");
    expect(await check(clients, { lstat })).toBe(false);
    expect(asked.filter((path) => path.endsWith("film.mov")), "nothing on it is looked at").toEqual([]);
  });

  it("is not, past its limits, not counting a file no checkpoint keeps", async () => {
    const { check, clients } = setup();
    expect(await check(clients, { maxBytes: 20, maxFiles: 3 })).toBe(true);
    expect(await check(clients, { maxBytes: 19 })).toBe(false);
    expect(await check(clients, { maxFiles: 2 })).toBe(false);
    const film = join(clients, "film.mov");
    writeFileSync(film, "");
    truncateSync(film, MAX_UNTRACKED_FILE_BYTES + 1);
    expect(await check(clients, { maxBytes: 20 })).toBe(true);
  });

  it("is not, once the folder was left", async () => {
    const { check, clients } = setup(), left = new AbortController();
    left.abort();
    expect(await check(clients, {}, left.signal)).toBe(false);
  });
});
