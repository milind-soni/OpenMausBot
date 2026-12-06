import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readRegistryFolder } from "./registry-folder.ts";

const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-registry-folder-")); scratch.push(path); return path; };
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

const BOTS = [{ id: "bot", threadId: "t1", tasks: [{ threadId: "t1", title: "See attachments/plan.png" }] }];
const ROOMS = [{ id: "room", threadId: "r1", memberIds: ["bot"], tasks: [{ threadId: "r1" }] }];

describe("readRegistryFolder: a data folder's bots and rooms with their threads inline, for readers outside the Store", () => {
  it("returns each part as stored, its text included, read once", () => {
    const root = directory();
    writeFileSync(join(root, "bots.json"), JSON.stringify(BOTS));
    writeFileSync(join(root, "groups.json"), JSON.stringify(ROOMS));
    const reads: string[] = [];
    const folder = readRegistryFolder(root, { read: (file) => { reads.push(file); return readFileSync(file, "utf8"); } });
    expect(folder.records("bots")).toEqual(BOTS);
    expect(folder.records("rooms")).toEqual(ROOMS);
    expect(folder.text("bots")).toBe(JSON.stringify(BOTS));
    expect(folder.records("bots")).toBe(folder.records("bots"));
    expect(reads).toEqual([join(root, "bots.json"), join(root, "groups.json")]);
  });

  it("lets every reader keep its own rule for a part never saved or damaged: the errors come out as they are", () => {
    const root = directory();
    writeFileSync(join(root, "groups.json"), "{not json");
    const folder = readRegistryFolder(root);
    expect(() => folder.records("bots")).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(() => folder.records("rooms")).toThrow(SyntaxError);
  });

  it("reads a part from where the caller found it, when that is not its own name in the folder", () => {
    const root = directory(), elsewhere = join(directory(), "moved.json");
    writeFileSync(elsewhere, JSON.stringify(BOTS));
    expect(readRegistryFolder(root, { at: { bots: elsewhere } }).records("bots")).toEqual(BOTS);
  });
});
