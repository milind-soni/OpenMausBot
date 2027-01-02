import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { moveKnownFile, SET_ASIDE_DIR } from "./cloud-send-files.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link) };
});

const sha = createHash("sha256").update("old").digest("hex");
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "omb-move-race-"));
  const from = join(root, "before"), to = join(root, "after");
  writeFileSync(from, "old");
  return { root, from, to };
};

afterEach(() => { vi.mocked(link).mockReset(); });

it("keeps a new file saved to the original name while the move finishes", async () => {
  const { root, from, to } = fixture();
  try {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (source, target) => {
      await fs.link(source, target);
      writeFileSync(from, "edited", { flag: "wx" });
    });
    expect(await moveKnownFile(root, from, to, sha)).toBe(true);
    expect([from, to].map((path) => readFileSync(path, "utf8"))).toEqual(["edited", "old"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each([true, false])("restores exclusively on a disk without hard links, concurrent save %s", async (save) => {
  const { root, from, to } = fixture();
  try {
    vi.mocked(link).mockImplementation(async () => {
      if (save && !readdirSync(root).includes("before")) writeFileSync(from, "edited", { flag: "wx" });
      throw new Error("ENOTSUP");
    });
    expect(await moveKnownFile(root, from, to, sha)).toBe(false);
    expect(readFileSync(from, "utf8")).toBe(save ? "edited" : "old");
    const folder = join(root, SET_ASIDE_DIR);
    expect(readdirSync(folder).map((path) => readFileSync(join(folder, path), "utf8"))).toEqual(save ? ["old"] : []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
