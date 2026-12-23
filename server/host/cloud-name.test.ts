import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { CLOUD_NAME_FILE, createCloudName } from "./cloud-name.ts";

const dirs: string[] = [];
const dir = () => { const made = mkdtempSync(join(tmpdir(), "omb-cloud-name-")); dirs.push(made); return made; };
afterEach(() => { for (const made of dirs.splice(0)) removeTempDir(made); });

describe("a personal Cloud's name", () => {
  it("is My Cloud until the Admin says one, then that one, also after a restart", () => {
    const dataDir = dir(), cloud = createCloudName({ dataDir });
    expect(cloud.name()).toBe("My Cloud");
    cloud.set("  Studio  ");
    expect(cloud.name()).toBe("Studio");
    expect(createCloudName({ dataDir }).name()).toBe("Studio");
    expect(JSON.parse(readFileSync(join(dataDir, CLOUD_NAME_FILE), "utf8"))).toEqual({ v: 1, name: "Studio" });
  });

  it("passes over a name that is none, and a damaged file", () => {
    const dataDir = dir(), cloud = createCloudName({ dataDir });
    cloud.set("Studio");
    for (const bad of ["", "   ", "a\nb", "x".repeat(81)]) cloud.set(bad);
    expect(cloud.name()).toBe("Studio");
    writeFileSync(join(dataDir, CLOUD_NAME_FILE), "{broken");
    expect(createCloudName({ dataDir }).name()).toBe("My Cloud");
  });
});
