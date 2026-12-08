// A FIFO swapped in for the file while its save is staged must be refused, not wait forever for a writer.
import { execFileSync } from "node:child_process";
import { constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createFileEdits } from "./file-edits.ts";

const swap = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      // Right after the staged file is made: the bot's process puts a FIFO where the file was.
      if (swap.path && typeof args[1] === "number" && args[1] & constants.O_CREAT) {
        rmSync(swap.path);
        execFileSync("mkfifo", [swap.path]);
        swap.path = "";
      }
      return handle;
    },
  };
});

let root = "";
afterEach(() => { swap.path = ""; if (root) rmSync(root, { recursive: true, force: true }); });

it.skipIf(process.platform === "win32")("refuses a save when a FIFO replaced the file while it was staged", async () => {
  root = mkdtempSync(join(tmpdir(), "omb-file-edits-fifo-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const path = join(workspace, "notes.md");
  writeFileSync(path, "notes\n");
  const store = createFileEdits({ dir: join(root, "data") });
  const { sha } = await store.open("t_1", path, [workspace]);
  swap.path = path;
  await expect(store.save({ threadId: "t_1", target: path, roots: [workspace], text: "new notes\n", base: sha, force: false }))
    .rejects.toMatchObject({ status: 409, code: "file_changed" });
}, 5_000);
