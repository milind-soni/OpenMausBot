import { describe, expect, it } from "vitest";

import { createDriveAccess, driveOf, type DriveAnswer } from "./drive-access.ts";

/** A probe that answers only when told to, like a macOS prompt waiting on the person. */
function heldProbe() {
  const asked: string[] = [];
  const waiting: Array<(answer: DriveAnswer) => void> = [];
  return {
    asked,
    probe: (drive: string) => { asked.push(drive); return new Promise<DriveAnswer>((answer) => { waiting.push(answer); }); },
    answer: (answer: DriveAnswer) => { for (const done of waiting.splice(0)) done(answer); },
  };
}

describe("driveOf", () => {
  it("names the mounted drive a macOS folder is on", () => {
    expect(driveOf("/Volumes/SSD/code/app", "darwin")).toBe("/Volumes/SSD");
    expect(driveOf("/Volumes/SSD", "darwin")).toBe("/Volumes/SSD");
    expect(driveOf("/Volumes/My Card/DCIM", "darwin")).toBe("/Volumes/My Card");
  });

  it("is null for the startup disk, a relative path and other systems", () => {
    for (const folder of ["/Users/me/code", "/Volumes", "/Volumes/", "Volumes/SSD/x", "/volumesx/SSD"]) expect(driveOf(folder, "darwin")).toBeNull();
    expect(driveOf("/Volumes/SSD/code", "linux")).toBeNull();
    expect(driveOf("/Volumes/SSD/code", "win32")).toBeNull();
  });
});

describe("createDriveAccess", () => {
  it("asks once per drive while the person has not answered, however many turns wait", async () => {
    const held = heldProbe();
    const access = createDriveAccess({ platform: "darwin", probe: held.probe });
    const turns = [access.reach(["/Volumes/SSD/a"]), access.reach(["/Volumes/SSD/b", "/Volumes/SSD/a"]), access.reach(["/Volumes/SSD/a"])];
    expect(held.asked).toEqual(["/Volumes/SSD"]);
    expect(access.ready("/Volumes/SSD/a")).toBe(false);
    held.answer("allowed");
    expect(await Promise.all(turns)).toEqual([null, null, null]);
    expect(access.ready("/Volumes/SSD/a")).toBe(true);
    expect(await access.reach(["/Volumes/SSD/c"])).toBeNull();
    expect(held.asked).toEqual(["/Volumes/SSD"]);
  });

  it("never asks for a folder on the startup disk", async () => {
    const held = heldProbe();
    const access = createDriveAccess({ platform: "darwin", probe: held.probe });
    expect(await access.reach(["/Users/me/code", null, undefined])).toBeNull();
    expect(access.ready("/Users/me/code")).toBe(true);
    expect(held.asked).toEqual([]);
  });

  it("refuses with where to allow it when macOS says no, and asks again next time", async () => {
    const answers: DriveAnswer[] = ["denied", "allowed"];
    const access = createDriveAccess({ platform: "darwin", probe: async () => answers.shift()! });
    expect(await access.reach(["/Volumes/SSD/a"])).toMatch(/SSD.*Privacy & Security/);
    expect(access.ready("/Volumes/SSD/a")).toBe(false);
    expect(await access.reach(["/Volumes/SSD/a"])).toBeNull();
    expect(access.ready("/Volumes/SSD/a")).toBe(true);
  });

  it("leaves a drive that is not there to the folder's own checks", async () => {
    const access = createDriveAccess({ platform: "darwin", probe: async () => "gone" });
    expect(await access.reach(["/Volumes/Unplugged/a"])).toBeNull();
    expect(access.ready("/Volumes/Unplugged/a")).toBe(false);
  });

  it("stops waiting after a while without asking again", async () => {
    const held = heldProbe();
    const access = createDriveAccess({ platform: "darwin", probe: held.probe, waitMs: 5 });
    expect(await access.reach(["/Volumes/SSD/a"])).toMatch(/waiting for your answer/);
    expect(await access.reach(["/Volumes/SSD/a"])).toMatch(/waiting for your answer/);
    expect(held.asked).toEqual(["/Volumes/SSD"]);
    held.answer("allowed");
    await Promise.resolve();
    expect(await access.reach(["/Volumes/SSD/a"])).toBeNull();
  });
});
