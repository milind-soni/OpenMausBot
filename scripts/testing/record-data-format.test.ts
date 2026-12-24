import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkPublishedFormatStep,
  dataFormatLabels,
  dataFormatStepProblem,
  declaredDataFormat,
  enableLargeVaultWrites,
  latestPublishedTag,
  releasedRecord,
} from "../record-data-format.mjs";
import { DATA_FORMAT, dataFormatStepProblem as serverStepProblem } from "../../server/data-format.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "record-data-format.mjs");
const source = readFileSync(join(ROOT, "server", "data-format.ts"), "utf8");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("record-data-format", () => {
  it("reads the two numbers the server declares", () => {
    expect(declaredDataFormat(source)).toEqual(DATA_FORMAT);
    expect(declaredDataFormat("export const DATA_FORMAT = { writes: 2, reads: 3 } as const;")).toEqual({ writes: 2, reads: 3 });
    expect(() => declaredDataFormat("export const DATA_FORMAT = formats();")).toThrow("no longer declares DATA_FORMAT");
  });

  it("labels an image with them", () => {
    expect(dataFormatLabels(source)).toEqual([`org.openmausbot.data-format.reads=${DATA_FORMAT.reads}`, `org.openmausbot.data-format.writes=${DATA_FORMAT.writes}`]);
    expect(dataFormatLabels("export const DATA_FORMAT = { writes: 2, reads: 3 } as const;")).toEqual(["org.openmausbot.data-format.reads=3", "org.openmausbot.data-format.writes=2"]);
  });

  it("records them under the version being released, with the confirmed published baseline when supplied", () => {
    expect(JSON.parse(releasedRecord("9.9.9", source))).toEqual({ version: "9.9.9", ...DATA_FORMAT });
    const published = { version: "9.9.8", writes: 2, reads: 2 };
    expect(JSON.parse(releasedRecord("9.9.9", source, published))).toEqual({ version: "9.9.9", ...DATA_FORMAT, published });
  });

  it("enables large Vault writes only after the previous release published a compatible reader", () => {
    const readFirst = "export const DATA_FORMAT = { writes: 1, reads: 2 } as const;";
    const previous = { version: "0.1.170", writes: 1, reads: 2 };
    expect(enableLargeVaultWrites(readFirst, previous, undefined)).toBe(readFirst);
    expect(enableLargeVaultWrites(readFirst, previous, { ...previous, reads: 1 })).toBe(readFirst);
    expect(enableLargeVaultWrites(readFirst, previous, { ...previous, version: "0.1.169" })).toBe(readFirst);
    const promoted = enableLargeVaultWrites(readFirst, previous, previous);
    expect(JSON.parse(releasedRecord("0.1.171", promoted))).toEqual({ version: "0.1.171", writes: 2, reads: 2 });
    expect(enableLargeVaultWrites(promoted, previous, previous)).toBe(promoted);
  });

  it("matches server/data-format.ts on every step transition and refuses a bump past an unpublished reader", () => {
    const cases: Array<[{ writes: number; reads: number }, { version: string; writes: number; reads: number }]> = [
      [{ writes: 2, reads: 2 }, { version: "0.1.197", writes: 2, reads: 2 }],
      [{ writes: 2, reads: 3 }, { version: "0.1.197", writes: 2, reads: 2 }],
      [{ writes: 3, reads: 3 }, { version: "0.1.198", writes: 2, reads: 3 }],
      [{ writes: 3, reads: 3 }, { version: "0.1.197", writes: 2, reads: 2 }],
      [{ writes: 2, reads: 4 }, { version: "0.1.197", writes: 2, reads: 2 }],
      [{ writes: 3, reads: 2 }, { version: "0.1.198", writes: 2, reads: 3 }],
      [{ writes: 2, reads: 2 }, { version: "0.1.198", writes: 2, reads: 3 }],
    ];
    for (const [current, published] of cases) {
      expect(dataFormatStepProblem(current, published)).toBe(serverStepProblem(current, published));
    }

    const writeThree = "export const DATA_FORMAT = { writes: 3, reads: 3 } as const;";
    expect(() => checkPublishedFormatStep(writeThree, { version: "0.1.198", writes: 2, reads: 3 })).not.toThrow();
    expect(() => checkPublishedFormatStep(writeThree, { version: "0.1.197", writes: 2, reads: 2 }))
      .toThrow("Refusing release bump against last published release 0.1.197: writes is 3, and release 0.1.197 reads only up to 2");
  });

  it("selects the highest semver published stable release tag, ignoring drafts, prereleases, and non-semver tags", () => {
    const releases = [
      { tag_name: "v0.1.200", draft: true, prerelease: false },
      { tag_name: "v0.1.199-rc.1", draft: false, prerelease: true },
      { tag_name: "v0.1.197", draft: false, prerelease: false },
      { tag_name: "v0.1.198", draft: false, prerelease: false },
      { tag_name: "v0.1.100", draft: false, prerelease: false },
      { tag_name: "stable", draft: false, prerelease: false },
    ];
    expect(latestPublishedTag(releases)).toBe("v0.1.198");
    expect(latestPublishedTag([{ tag_name: "v0.1.199", draft: true, prerelease: false }])).toBeNull();
  });

  it("supports --select-published (including paginated arrays) and --format-json on the CLI", () => {
    const selected = spawnSync(process.execPath, [SCRIPT, "--select-published"], {
      input: JSON.stringify([{ tag_name: "v0.1.197", draft: false, prerelease: false }])
        + "\n"
        + JSON.stringify([
          { tag_name: "v0.1.199", draft: true, prerelease: false },
          { tag_name: "v0.1.198", draft: false, prerelease: false },
        ]),
      encoding: "utf8",
    });
    expect(selected.status).toBe(0);
    expect(selected.stdout.trim()).toBe("v0.1.198");

    const dir = mkdtempSync(join(tmpdir(), "omb-record-format-"));
    dirs.push(dir);
    const sampleSource = join(dir, "data-format.ts");
    writeFileSync(sampleSource, "export const DATA_FORMAT = { writes: 2, reads: 3 } as const;\n");
    const formatted = spawnSync(process.execPath, [SCRIPT, "--format-json", "v0.1.198", sampleSource], { encoding: "utf8" });
    expect(formatted.status).toBe(0);
    expect(JSON.parse(formatted.stdout)).toEqual({ version: "0.1.198", writes: 2, reads: 3 });
  });
});
