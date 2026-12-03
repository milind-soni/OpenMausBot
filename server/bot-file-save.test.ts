import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { placeFile, saveTarget } from "./bot-file-save.ts";
import { SECRET_FOLDER } from "./secret-folder.ts";

const scratch = () => realpathSync.native(mkdtempSync(join(tmpdir(), "omb-file-save-")));
const MP4 = [".mp4", ".webm"];
const folders = (root: string, vmWorkspace: string | null = null) => async () => ({ roots: [root], vmWorkspace });

it("saves a relative path under the working folder, making its folders", async () => {
  const root = scratch();
  const target = await saveTarget("videos/ad/shot-1.mp4", folders(root), MP4);
  expect(target).toEqual({ dir: join(root, "videos/ad"), stem: "shot-1", shownDir: "videos/ad/" });
  expect(await placeFile(target as Exclude<typeof target, string>, ".mp4", Buffer.from("clip"))).toBe("videos/ad/shot-1.mp4");
  expect(readFileSync(join(root, "videos/ad/shot-1.mp4"), "utf8")).toBe("clip");
});

it("maps a path in the Local VM's workspace onto its folder on this computer", async () => {
  const root = scratch(), vm = scratch();
  expect(await saveTarget("/home/cua/workspace/out/clip.mp4", folders(root, vm), MP4)).toMatchObject({ dir: join(vm, "out"), shownDir: "/home/cua/workspace/out/" });
});

it("refuses a path that leaves the bot's folders, and makes no folder outside them", async () => {
  const root = scratch(), outside = scratch();
  for (const path of ["../escape.mp4", join(outside, "new-folder/clip.mp4"), "/etc/clip.mp4", "videos/../../x.mp4"]) {
    expect(await saveTarget(path, folders(root), MP4), path).toMatch(/only be saved in your working folder/);
  }
  expect(existsSync(join(outside, "new-folder"))).toBe(false);
});

it("refuses a folder that is a link out of the bot's folders, and the secret folder", async () => {
  const root = scratch(), outside = scratch();
  symlinkSync(outside, join(root, "out"));
  mkdirSync(join(root, SECRET_FOLDER));
  expect(await saveTarget("out/clip.mp4", folders(root), MP4)).toMatch(/only be saved in your working folder/);
  expect(await saveTarget("out/deeper/clip.mp4", folders(root), MP4)).toMatch(/only be saved in your working folder/);
  expect(existsSync(join(outside, "deeper"))).toBe(false);
  expect(await saveTarget(`${SECRET_FOLDER}/clip.mp4`, folders(root), MP4)).toMatch(/only be saved in your working folder/);
});

it("refuses another file type, a hidden name and a name that is already there, a dangling link included", async () => {
  const root = scratch();
  writeFileSync(join(root, "taken.mp4"), "old");
  symlinkSync(join(root, "nowhere"), join(root, "link.mp4"));
  expect(await saveTarget("clip.sh", folders(root), MP4)).toMatch(/\.mp4 or \.webm/);
  expect(await saveTarget(".hidden.mp4", folders(root), MP4)).toMatch(/plain file name/);
  expect(await saveTarget("taken.mp4", folders(root), MP4)).toBe("taken.mp4 already exists, choose another name.");
  expect(await saveTarget("link.mp4", folders(root), MP4)).toBe("link.mp4 already exists, choose another name.");
});

it("never replaces a file that appeared after the check: the result takes the next free name", async () => {
  const root = scratch();
  const target = await saveTarget("clip.mp4", folders(root), MP4);
  writeFileSync(join(root, "clip.mp4"), "someone else's");
  symlinkSync(join(root, "nowhere"), join(root, "clip-2.mp4"));
  const source = join(scratch(), "download.part");
  writeFileSync(source, "new clip");
  expect(await placeFile(target as Exclude<typeof target, string>, ".mp4", source)).toBe("clip-3.mp4");
  expect(readFileSync(join(root, "clip.mp4"), "utf8")).toBe("someone else's");
  expect(readFileSync(join(root, "clip-3.mp4"), "utf8")).toBe("new clip");
  expect(existsSync(join(root, "nowhere"))).toBe(false);
});

it("writes nothing when the checked folder was swapped for a link out of the bot's folders while the file was made", async () => {
  const root = scratch(), outside = scratch();
  const target = await saveTarget("shots/clip.mp4", folders(root), MP4);
  renameSync(join(root, "shots"), join(root, "shots-old"));
  symlinkSync(outside, join(root, "shots"), "junction");
  await expect(placeFile(target as Exclude<typeof target, string>, ".mp4", Buffer.from("clip"))).rejects.toThrow(/only be saved in your working folder/);
  expect(readdirSync(outside)).toEqual([]);
});
