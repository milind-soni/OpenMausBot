import { createCipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Header } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";
import { archiveCheckpointsEntry, caseVariantCheckpointsEntry, hostPreservesCase } from "./workspace-backup-paths.ts";

// Pretend the host folds case, wherever these tests run: a `Checkpoints` folder here cannot be kept apart from
// `checkpoints`, so a restore carrying both must stop instead of merging user data into the checkpoint history.
vi.mock("./workspace-backup-paths.ts", async (original) => ({ ...(await original<typeof import("./workspace-backup-paths.ts")>()), hostPreservesCase: () => false }));

const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
const directory = () => {
  const dir = scratch[scratch.push(mkdtempSync(join(tmpdir(), "omb-backup-fold-"))) - 1]!;
  return dir;
};
afterEach(() => { for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true }); });

// A forged backup is the test's own: one salt for all of them, so its password key is derived once.
const FORGED_SALT = randomBytes(16);
function encryptedPayload(root: string, plaintext: Buffer): string {
  const salt = FORGED_SALT;
  const iv = randomBytes(12);
  const header = Buffer.concat([Buffer.from("OMB-WORKSPACE-1\n"), salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(PASSWORD, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 ** 2 }), iv);
  cipher.setAAD(header);
  const path = join(root, "malicious.ombbackup");
  writeFileSync(path, Buffer.concat([header, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]));
  return path;
}
function tarEntry(path: string, type: "File" | "Directory" = "File", content = ""): Buffer {
  const header = new Header({ path, type, size: Buffer.byteLength(content), mode: 0o600 });
  const block = Buffer.alloc(512);
  header.encode(block);
  const body = Buffer.from(content);
  return Buffer.concat([block, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));
const file = (path: string, content: string) => ({ path, type: "file", size: Buffer.byteLength(content), mode: 0o600, sha256: createHash("sha256").update(content).digest("hex") });

describe("a file system that cannot keep Checkpoints apart from checkpoints", () => {
  it("tells the legacy lowercase history from a case-variant folder by exact name", () => {
    expect(hostPreservesCase()).toBe(false);
    expect(archiveCheckpointsEntry("checkpoints")).toBe(true);
    expect(archiveCheckpointsEntry("checkpoints/turn.git")).toBe(true);
    expect(archiveCheckpointsEntry("Checkpoints")).toBe(false);
    expect(archiveCheckpointsEntry("Checkpoints/user.txt")).toBe(false);
    expect(caseVariantCheckpointsEntry("Checkpoints")).toBe(true);
    expect(caseVariantCheckpointsEntry("Checkpoints/user.txt")).toBe(true);
    expect(caseVariantCheckpointsEntry("checkpoints")).toBe(false);
    expect(caseVariantCheckpointsEntry("checkpoints/turn.git")).toBe(false);
    expect(caseVariantCheckpointsEntry("sub/Checkpoints")).toBe(false);
  });

  it("stops a restore carrying a case-variant Checkpoints folder with an explicit word", async () => {
    const source = directory();
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });
    const probe = await stageWorkspaceBackup(source, exported.path, { password: PASSWORD });
    const base = readJson(join(source, ".backups", probe.id, "staged", "manifest.json"));
    const user = "USER_DATA";
    const manifest = {
      ...base,
      entries: [...base.entries, { path: "Checkpoints", type: "directory", size: 0, mode: 0o700 }, file("Checkpoints/user.txt", user)],
      summary: { ...base.summary, directories: base.summary.directories + 1, files: base.summary.files + 1, bytes: base.summary.bytes + Buffer.byteLength(user) },
    };
    const archive = encryptedPayload(source, Buffer.concat([
      tarEntry("manifest.json", "File", JSON.stringify(manifest)), tarEntry("data", "Directory"), tarEntry("data/Checkpoints", "Directory"),
      tarEntry("data/Checkpoints/user.txt", "File", user), Buffer.alloc(1024),
    ]));
    const target = directory();
    await expect(stageWorkspaceBackup(target, archive, { password: PASSWORD })).rejects.toThrow(/cannot keep apart from checkpoints/);
    expect(existsSync(join(target, "Checkpoints"))).toBe(false);
  });

  it("still skips the legacy lowercase checkpoints entries without a word", async () => {
    const source = directory();
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });
    const probe = await stageWorkspaceBackup(source, exported.path, { password: PASSWORD });
    const base = readJson(join(source, ".backups", probe.id, "staged", "manifest.json"));
    const history = "SHADOW_GIT_HISTORY";
    const note = "kept";
    const manifest = {
      ...base,
      entries: [...base.entries, { path: "checkpoints", type: "directory", size: 0, mode: 0o700 }, file("checkpoints/turn.git", history), file("note.txt", note)],
      summary: { ...base.summary, directories: base.summary.directories + 1, files: base.summary.files + 2, bytes: base.summary.bytes + Buffer.byteLength(history) + Buffer.byteLength(note) },
    };
    const archive = encryptedPayload(source, Buffer.concat([
      tarEntry("manifest.json", "File", JSON.stringify(manifest)), tarEntry("data", "Directory"), tarEntry("data/checkpoints", "Directory"),
      tarEntry("data/checkpoints/turn.git", "File", history), tarEntry("data/note.txt", "File", note), Buffer.alloc(1024),
    ]));
    const target = directory();
    const staged = await stageWorkspaceBackup(target, archive, { password: PASSWORD });
    commitPendingWorkspaceRestore(target, staged.id);
    expect(applyPendingWorkspaceRestore(target)).toMatchObject({ restored: true });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe(note);
    expect(existsSync(join(target, "checkpoints"))).toBe(false);
  });
});
