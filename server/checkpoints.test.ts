import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Shadow repos live under DATA_DIR, which server/testing/setup.ts points at a disposable home before config.ts loads.
import { KEEP_MS, KEEP_PER_FOLDER, isKept, keep, keepable, putBack } from "./checkpoints-keep.ts";
import { CHECKPOINTS_DIR, GC_EVERY_COMMITS, diffWorkingTree, prime, quiet, refusalReason, release, serialize, serializeWorktree, snapshot } from "./checkpoints.ts";
import { deferYielded, dropYielded, hasForeground, takeYielded, trackCollection, untrackCollection, yieldSiblings } from "./checkpoints-worktree.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const scratchDirs: string[] = [];
afterAll(async () => {
  for (const dir of scratchDirs) await removeTempDir(dir);
});

let seq = 0;
function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), "omb-ckpt-ws-"));
  scratchDirs.push(cwd);
  seq += 1;
  return { bot: `ckpt-test-bot-${seq}`, cwd };
}
function shadowOf(bot: string, cwd: string): string {
  return join(CHECKPOINTS_DIR, bot, createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16));
}

function snapshotsIn(bot: string, cwd: string): { hash: string; label: string }[] {
  const lines = userGit(shadowOf(bot, cwd), "log", "--format=%H%x09%s").split("\n").filter(Boolean);
  lines.pop(); // the root of the log is always the empty base marker
  return lines.map((line) => {
    const [hash, ...label] = line.split("\t");
    return { hash: hash!, label: label.join("\t") };
  });
}

/** release() queues behind the folder's operations, and releasing a pin never taken is a no-op. */
async function drain(bot: string, cwd: string): Promise<void> {
  await release(bot, cwd, "test-drain");
}

/** Gives the shadow the longer history of an old version: the next snapshot compacts it, which makes a collection due
 * without GC_EVERY_COMMITS snapshots. */
function makeCollectionDue(bot: string, cwd: string): void {
  userGit(shadowOf(bot, cwd), "commit", "--allow-empty", "-m", "a commit on top of the last snapshot");
}

/** The settled diff releases the collection the snapshot before it made due. */
async function churnUntilCollected(bot: string, cwd: string): Promise<void> {
  makeCollectionDue(bot, cwd);
  writeFileSync(join(cwd, "churn.txt"), "churn");
  const hash = await snapshot(bot, cwd, "churn");
  expect(hash).toMatch(/^[0-9a-f]{40}$/);
  await diffWorkingTree(bot, cwd, hash!);
  await drain(bot, cwd);
}

/** The user's own git, as the user would run it — no shadow env involved. */
function userGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "User",
      GIT_AUTHOR_EMAIL: "user@example.com",
      GIT_COMMITTER_NAME: "User",
      GIT_COMMITTER_EMAIL: "user@example.com",
    },
  });
}

describe("snapshot", () => {
  it("cancels optional digest capture without disabling later checkpoints", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    expect(await snapshot(bot, cwd, "cancelled capture", AbortSignal.abort())).toBeNull();
    expect(existsSync(shadowOf(bot, cwd))).toBe(false);
    expect(await snapshot(bot, cwd, "next turn")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("creates a checkpoint commit and is idempotent while nothing changes", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const first = await snapshot(bot, cwd, "turn 11111111");
    expect(first).toMatch(/^[0-9a-f]{40}$/);

    const again = await snapshot(bot, cwd, "turn 22222222");
    expect(again).toBe(first);
    expect(snapshotsIn(bot, cwd)).toEqual([{ hash: first, label: "turn 11111111" }]);

    writeFileSync(join(cwd, "a.txt"), "two");
    const second = await snapshot(bot, cwd, "turn 33333333");
    expect(second).toMatch(/^[0-9a-f]{40}$/);
    expect(second).not.toBe(first);
    expect(snapshotsIn(bot, cwd).map((c) => c.label)).toEqual(["turn 33333333"]);
  });

  it("keeps only the newest usable checkpoint", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "obsolete payload");
    await snapshot(bot, cwd, "old turn");
    writeFileSync(join(cwd, "a.txt"), "latest payload");
    const latest = await snapshot(bot, cwd, "latest turn");
    expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([latest]);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("latest payload");
  });

  it("reclaims obsolete content on the GC throttle, behind the turn's settled diff, never every snapshot", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "obsolete payload");
    const first = await snapshot(bot, cwd, "old turn");
    const shadow = shadowOf(bot, cwd);
    const oldBlob = userGit(shadow, "rev-parse", `${first}:a.txt`).trim();
    writeFileSync(join(cwd, "a.txt"), "payload 2");
    await snapshot(bot, cwd, "turn 2");
    await drain(bot, cwd);
    expect(() => userGit(shadow, "cat-file", "-e", oldBlob)).not.toThrow();
    expect(GC_EVERY_COMMITS).toBeGreaterThan(3);
    for (let turn = 3; turn < GC_EVERY_COMMITS; turn += 1) {
      writeFileSync(join(cwd, "a.txt"), `payload ${turn}`);
      expect(await snapshot(bot, cwd, `turn ${turn}`)).toMatch(/^[0-9a-f]{40}$/);
    }
    await drain(bot, cwd);
    expect(() => userGit(shadow, "cat-file", "-e", oldBlob)).not.toThrow();
    writeFileSync(join(cwd, "a.txt"), "latest payload");
    const latest = await snapshot(bot, cwd, "latest turn");
    await drain(bot, cwd);
    expect(() => userGit(shadow, "cat-file", "-e", oldBlob)).not.toThrow();
    expect(await diffWorkingTree(bot, cwd, latest!)).toEqual({ changed: [], added: [], deleted: [] });
    await drain(bot, cwd);
    expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([latest]);
    expect(() => userGit(shadow, "cat-file", "-e", oldBlob)).toThrow();
    expect(userGit(shadow, "cat-file", "-p", `${latest}:a.txt`)).toBe("latest payload");
  });

  // Each case below is one where an incremental `add -A` alone would differ from a from-empty rebuild.

  // Case-insensitive volumes (macOS default APFS, Windows NTFS): the shadow
  // repo gets core.ignorecase=true, so an incremental add keeps old spellings.
  const caseInsensitiveTmp = (() => {
    const probe = mkdtempSync(join(tmpdir(), "omb-ckpt-case-"));
    scratchDirs.push(probe);
    writeFileSync(join(probe, "probe"), "");
    return existsSync(join(probe, "PROBE"));
  })();
  const treeNames = (shadow: string, hash: string | null) =>
    userGit(shadow, "ls-tree", "-r", "-z", "--name-only", hash!).split("\0").filter(Boolean).map(name => name.normalize("NFC")).sort();

  it.runIf((process.platform === "darwin" || process.platform === "win32") && caseInsensitiveTmp)(
    "records a case-only rename of a file, a folder and a dotfile like a from-empty rebuild",
    async () => {
      const { bot, cwd } = workspace();
      writeFileSync(join(cwd, "r0"), "file");
      mkdirSync(join(cwd, "Docs"));
      writeFileSync(join(cwd, "Docs", "a.txt"), "in a folder");
      writeFileSync(join(cwd, ".GITIGNORE"), "# rules\n");
      const shadow = shadowOf(bot, cwd);
      const first = await snapshot(bot, cwd, "original spelling");
      expect(treeNames(shadow, first)).toEqual([".GITIGNORE", "Docs/a.txt", "r0"]);
      renameSync(join(cwd, "r0"), join(cwd, "R0"));
      renameSync(join(cwd, "Docs"), join(cwd, "docs"));
      renameSync(join(cwd, ".GITIGNORE"), join(cwd, ".gitignore"));
      expect(await diffWorkingTree(bot, cwd, first!)).toEqual({
        changed: [],
        added: [".gitignore", "R0", "docs/a.txt"],
        deleted: [".GITIGNORE", "Docs/a.txt", "r0"],
      });
      const renamed = await snapshot(bot, cwd, "new spelling");
      expect(treeNames(shadow, renamed)).toEqual([".gitignore", "R0", "docs/a.txt"]);
      expect(await snapshot(bot, cwd, "unchanged")).toBe(renamed);
    },
  );

  it.runIf((process.platform === "darwin" || process.platform === "win32") && caseInsensitiveTmp)(
    "compares decomposed (NFD) names in NFC when looking for a case-only rename",
    async () => {
      const { bot, cwd } = workspace();
      writeFileSync(join(cwd, "École.txt"), "accent");
      const shadow = shadowOf(bot, cwd);
      expect(treeNames(shadow, await snapshot(bot, cwd, "upper"))).toEqual(["École.txt"]);
      renameSync(join(cwd, "École.txt"), join(cwd, "école.txt"));
      expect(treeNames(shadow, await snapshot(bot, cwd, "lower"))).toEqual(["école.txt"]);
    },
  );

  it("drops a newly ignored file from the next snapshot and the settled diff", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "source");
    writeFileSync(join(cwd, "secret.txt"), "tracked until ignored");
    const first = await snapshot(bot, cwd, "before ignore");
    const shadow = shadowOf(bot, cwd);
    expect(userGit(shadow, "ls-tree", "-r", "--name-only", first!).trim().split("\n")).toEqual(["a.txt", "secret.txt"]);
    writeFileSync(join(cwd, ".gitignore"), "secret.txt\n");
    expect(await diffWorkingTree(bot, cwd, first!)).toEqual({ changed: [], added: [".gitignore"], deleted: ["secret.txt"] });
    const second = await snapshot(bot, cwd, "after ignore");
    expect(userGit(shadow, "ls-tree", "-r", "--name-only", second!).trim().split("\n")).toEqual([".gitignore", "a.txt"]);
    expect(readFileSync(join(cwd, "secret.txt"), "utf8")).toBe("tracked until ignored");
  });

  it("matches a from-empty rebuild when a folder becomes, then stops being, a nested repo", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "outer");
    mkdirSync(join(cwd, "lib"));
    writeFileSync(join(cwd, "lib", "b.txt"), "inner");
    const shadow = shadowOf(bot, cwd);
    const tree = (hash: string | null) => userGit(shadow, "ls-tree", "-r", hash!).trim().split("\n").map(line => {
      const [meta, path] = line.split("\t");
      return `${meta!.split(" ")[0]} ${path}`;
    });
    expect(tree(await snapshot(bot, cwd, "plain folder"))).toEqual(["100644 a.txt", "100644 lib/b.txt"]);
    userGit(join(cwd, "lib"), "init");
    userGit(join(cwd, "lib"), "add", "-A");
    userGit(join(cwd, "lib"), "commit", "-m", "inner");
    expect(tree(await snapshot(bot, cwd, "nested repo"))).toEqual(["100644 a.txt", "160000 lib"]);
    rmSync(join(cwd, "lib", ".git"), { recursive: true, force: true });
    expect(tree(await snapshot(bot, cwd, "plain again"))).toEqual(["100644 a.txt", "100644 lib/b.txt"]);
  });

  it("keeps a pinned pre-turn commit through a sibling turn's snapshot until it is released", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "before A");
    const hashA = await snapshot(bot, cwd, "turn A", undefined, { pin: "dispatch-A" });
    writeFileSync(join(cwd, "a.txt"), "A edited");
    const hashB = await snapshot(bot, cwd, "turn B", undefined, { pin: "dispatch-B" });
    expect(hashB).not.toBe(hashA);
    expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([hashB]);
    expect(await diffWorkingTree(bot, cwd, hashA!)).toEqual({ changed: ["a.txt"], added: [], deleted: [] });
    expect(() => userGit(shadow, "cat-file", "-e", `${hashA}^{commit}`)).not.toThrow();
    expect(() => userGit(shadow, "cat-file", "-e", `${hashB}^{commit}`)).not.toThrow();
    await release(bot, cwd, "dispatch-A");
    await release(bot, cwd, "dispatch-B");
    await churnUntilCollected(bot, cwd);
    expect(() => userGit(shadow, "cat-file", "-e", `${hashA}^{commit}`)).toThrow();
    expect(() => userGit(shadow, "cat-file", "-e", `${hashB}^{commit}`)).toThrow();
    await release(bot, cwd, "dispatch-A");
    await release(bot, cwd, "never-pinned");
  }, process.platform === "win32" ? 60_000 : 20_000);

  it("sweeps pins a previous process left behind, on first use of the shadow", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "crashed mid-turn");
    const leaked = await snapshot(bot, cwd, "turn X", undefined, { pin: "dispatch-X" });
    expect(userGit(shadow, "for-each-ref", "refs/omb-live/").trim()).toContain(leaked);
    // a new process: fresh module state (nothing swept yet), same test home
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    expect(fresh.CHECKPOINTS_DIR).toBe(CHECKPOINTS_DIR);
    writeFileSync(join(cwd, "a.txt"), "next start");
    const next = await fresh.snapshot(bot, cwd, "turn Y");
    expect(next).not.toBe(leaked);
    expect(userGit(shadow, "for-each-ref", "refs/omb-live/").trim()).toBe("");
    expect(await fresh.diffWorkingTree(bot, cwd, next!)).toEqual({ changed: [], added: [], deleted: [] });
    await fresh.release(bot, cwd, "test-drain");
    expect(() => userGit(shadow, "cat-file", "-e", `${leaked}^{commit}`)).toThrow();
  });

  it("excludes tagged cache directories", async () => {
    const { bot, cwd } = workspace();
    const cache = join(cwd, "custom-target");
    mkdirSync(cache);
    writeFileSync(join(cwd, "a.txt"), "source");
    writeFileSync(join(cache, "artifact"), "old build");
    await snapshot(bot, cwd, "before cache tag");
    writeFileSync(join(cache, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    const latest = await snapshot(bot, cwd, "tagged cache");
    const shadow = join(CHECKPOINTS_DIR, bot,
      createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16));
    expect(userGit(shadow, "ls-tree", "-r", "--name-only", latest!).trim()).toBe("a.txt");
  });

  it("never snapshots excluded or gitignored files", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    writeFileSync(join(cwd, ".gitignore"), "secret.txt\n");
    writeFileSync(join(cwd, "secret.txt"), "user-ignored, not checkpointed");
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "node_modules", "x.txt"), "installed dependency");
    writeFileSync(join(cwd, ".env"), "API_KEY=hunter2");
    writeFileSync(join(cwd, "run.log"), "log line");
    mkdirSync(join(cwd, ".openmausbot-secrets", "thread-1"), { recursive: true });
    writeFileSync(join(cwd, ".openmausbot-secrets", "thread-1", "card-1"), "sk_secret_file");
    const checkpoint = await snapshot(bot, cwd, "turn 1");
    expect(userGit(shadowOf(bot, cwd), "ls-tree", "-r", "--name-only", checkpoint!).trim().split("\n")).toEqual([".gitignore", "a.txt"]);
  });

  it("compacts legacy history even when the workspace has not changed", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "old");
    await snapshot(bot, cwd, "original");
    const shadow = join(CHECKPOINTS_DIR, bot,
      createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16));
    for (const text of ["middle", "latest"]) {
      writeFileSync(join(cwd, "a.txt"), text);
      userGit(shadow, "--work-tree", cwd, "add", "-A");
      userGit(shadow, "commit", "-m", text);
    }
    expect(snapshotsIn(bot, cwd)).toHaveLength(3);
    const hash = await snapshot(bot, cwd, "unchanged");
    expect(snapshotsIn(bot, cwd)).toEqual([{ hash, label: "latest" }]);
    expect(userGit(shadow, "rev-list", "--count", "HEAD").trim()).toBe("2");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("latest");
  });

  it.skipIf(process.platform === "win32")("keeps the last complete backup when a new snapshot cannot read a file", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "recoverable");
    const first = await snapshot(bot, cwd, "complete");
    writeFileSync(join(cwd, "a.txt"), "unfinished");
    const locked = join(cwd, "locked.txt");
    writeFileSync(locked, "not readable");
    chmodSync(locked, 0o000);
    try {
      expect(await snapshot(bot, cwd, "incomplete")).toBeNull();
      expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([first]);
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("unfinished");
    } finally {
      chmodSync(locked, 0o600);
    }
  });

  it("never touches the user's folder itself (no .git appears in cwd)", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    await snapshot(bot, cwd, "turn 1");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
  });

  it("serializes concurrent snapshots instead of corrupting the shadow index", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const hashes = await Promise.all([
      snapshot(bot, cwd, "turn a"),
      snapshot(bot, cwd, "turn b"),
      snapshot(bot, cwd, "turn c"),
    ]);
    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(hashes).size).toBe(1);
  });
});

describe("nested and user-owned git repos", () => {
  it("accepts a nested git repo as a gitlink and stays idempotent while it churns", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const nested = join(cwd, "lib");
    mkdirSync(nested);
    userGit(nested, "init");
    writeFileSync(join(nested, "inner.txt"), "inner");
    userGit(nested, "add", "-A");
    userGit(nested, "commit", "-m", "inner commit");
    const nestedHead = userGit(nested, "rev-parse", "HEAD").trim();

    const first = await snapshot(bot, cwd, "turn 1");
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(nested, "inner.txt"), "inner edited, uncommitted");
    const second = await snapshot(bot, cwd, "turn 2");
    expect(second).toBe(first);
    expect(userGit(nested, "rev-parse", "HEAD").trim()).toBe(nestedHead);
  });

  it("never touches the user's own repo when the workspace IS one", async () => {
    const { bot, cwd } = workspace();
    userGit(cwd, "init");
    writeFileSync(join(cwd, "a.txt"), "one");
    userGit(cwd, "add", "-A");
    userGit(cwd, "commit", "-m", "user's own commit");
    const userHead = userGit(cwd, "rev-parse", "HEAD").trim();

    const checkpoint = await snapshot(bot, cwd, "turn 1");
    expect(checkpoint).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(cwd, "a.txt"), "two");
    expect(await diffWorkingTree(bot, cwd, checkpoint!)).toEqual({ changed: ["a.txt"], added: [], deleted: [] });

    expect(userGit(cwd, "rev-parse", "HEAD").trim()).toBe(userHead);
    expect(userGit(cwd, "log", "--format=%s").trim()).toBe("user's own commit");
    expect(userGit(cwd, "status", "--porcelain")).toBe(" M a.txt\n");
  });
});

describe("refusals", () => {
  it("refuses the home folder, protected folders, and missing paths", async () => {
    const { bot } = workspace();
    expect(refusalReason(homedir())).not.toBeNull();
    expect(refusalReason("/")).not.toBeNull();
    expect(refusalReason(join(homedir(), "Documents"))).not.toBeNull();
    expect(refusalReason(join(tmpdir(), "omb-ckpt-definitely-missing-xyz"))).not.toBeNull();
    expect(refusalReason("relative/path")).not.toBeNull();

    expect(await snapshot(bot, homedir(), "turn 1")).toBeNull();
    const { cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    expect(await snapshot(bot, cwd, "turn 2")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("refuses a symlink that resolves to the home folder", async () => {
    const { bot, cwd } = workspace();
    const linkedHome = join(cwd, "linked-home");
    symlinkSync(homedir(), linkedHome, process.platform === "win32" ? "junction" : "dir");

    expect(refusalReason(linkedHome)).toBe("checkpoints are not taken in the home folder");
    expect(await snapshot(bot, linkedHome, "turn 1")).toBeNull();
  });

  // Windows folder names are case-insensitive. Side-effect-free checks only: a missed refusal would stage the whole home.
  it.runIf(process.platform === "win32")("refuses the home and protected folders in any Windows spelling", () => {
    expect(refusalReason(homedir().toLowerCase())).toBe("checkpoints are not taken in the home folder");
    expect(refusalReason(homedir().toUpperCase())).toBe("checkpoints are not taken in the home folder");
    for (const [name, spelling] of [["Desktop", "DESKTOP"], ["Documents", "documents"], ["Downloads", "DownLoads"]]) {
      // A machine without the folder answers "does not exist", also a refusal.
      const expected = existsSync(join(homedir(), name!))
        ? `checkpoints are not taken in the ${name} folder`
        : "the working folder does not exist";
      expect(refusalReason(join(homedir(), spelling!))).toBe(expected);
    }
    // The 8.3 alias of Documents, on volumes that keep short names.
    const shortDocuments = join(homedir(), "DOCUME~1");
    if (existsSync(shortDocuments) && existsSync(join(homedir(), "Documents"))) {
      expect(refusalReason(shortDocuments)).toBe("checkpoints are not taken in the Documents folder");
    }
  });
});

describe("diffWorkingTree", () => {
  it("names settled changes without replacing the pre-turn snapshot", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "keep.txt"), "same");
    writeFileSync(join(cwd, "edit.txt"), "before");
    writeFileSync(join(cwd, "gone.txt"), "bye");
    const before = await snapshot(bot, cwd, "turn aaaaaaaa");
    writeFileSync(join(cwd, "edit.txt"), "after");
    writeFileSync(join(cwd, "new.txt"), "hello");
    unlinkSync(join(cwd, "gone.txt"));
    expect(before).not.toBeNull();
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({
      changed: ["edit.txt"],
      added: ["new.txt"],
      deleted: ["gone.txt"],
    });
    expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([before]);
  });

  it("reports no changes and refuses protected folders", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const hash = await snapshot(bot, cwd, "turn bbbbbbbb");
    expect(await diffWorkingTree(bot, cwd, hash!)).toEqual({ changed: [], added: [], deleted: [] });
    expect(await diffWorkingTree(bot, homedir(), hash!)).toBeNull();
  });
});

describe("prime", () => {
  it("reads the folder ahead of a turn without moving the last snapshot, and the turn still snapshots what it finds", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "before the last turn");
    const last = await snapshot(bot, cwd, "last turn");
    writeFileSync(join(cwd, "a.txt"), "after the last turn");
    writeFileSync(join(cwd, "b.txt"), "made by the last turn");
    expect(await prime(bot, cwd)).toBe(true);
    // The state before the last turn is still the newest snapshot, and nothing is pinned.
    expect(snapshotsIn(bot, cwd).map(c => c.hash)).toEqual([last]);
    expect(userGit(shadow, "show", `${last}:a.txt`)).toBe("before the last turn");
    expect(userGit(shadow, "for-each-ref", "refs/omb-live/").trim()).toBe("");
    // The person edits the folder outside the app, after the folder was read.
    writeFileSync(join(cwd, "a.txt"), "edited outside the app");
    const turn = await snapshot(bot, cwd, "next turn", undefined, { pin: "dispatch-P" });
    expect(userGit(shadow, "show", `${turn}:a.txt`)).toBe("edited outside the app");
    expect(userGit(shadow, "show", `${turn}:b.txt`)).toBe("made by the last turn");
    writeFileSync(join(cwd, "a.txt"), "edited by the turn");
    expect(await diffWorkingTree(bot, cwd, turn!)).toEqual({ changed: ["a.txt"], added: [], deleted: [] });
    await release(bot, cwd, "dispatch-P");
  });

  it("reads a folder no turn has run in, and that folder's first turn is checkpointed as the turn found it", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    mkdirSync(join(cwd, "src"));
    for (let n = 0; n < 40; n += 1) writeFileSync(join(cwd, "src", `file${n}.txt`), `file ${n}`);
    expect(await prime(bot, cwd)).toBe(true);
    expect(snapshotsIn(bot, cwd)).toEqual([]);
    writeFileSync(join(cwd, "src", "file0.txt"), "edited before the first message");
    const first = await snapshot(bot, cwd, "first turn", undefined, { pin: "dispatch-Q" });
    expect(userGit(shadow, "show", `${first}:src/file0.txt`)).toBe("edited before the first message");
    expect(userGit(shadow, "ls-tree", "-r", "--name-only", first!).trim().split("\n")).toHaveLength(40);
    unlinkSync(join(cwd, "src", "file1.txt"));
    expect(await diffWorkingTree(bot, cwd, first!)).toEqual({ changed: [], added: [], deleted: ["src/file1.txt"] });
    await release(bot, cwd, "dispatch-Q");
  });

  it("neither waits for another bot at work in the same folder nor holds that bot's turn up", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    let finish!: () => void;
    const other = serializeWorktree(cwd, undefined, () => new Promise<void>((resolve) => { finish = resolve; }));
    expect(await prime(bot, cwd)).toBe(true);
    finish();
    await other;
  });

  it("stopped before it ends, or refused, changes nothing for the turns after it", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    for (let n = 0; n < 200; n += 1) writeFileSync(join(cwd, `file${n}.txt`), `file ${n}`);
    const stopped = new AbortController();
    const reading = prime(bot, cwd, stopped.signal);
    // A message sent while the folder is still being read waits for that read, never beside it.
    const sent = snapshot(bot, cwd, "sent while reading", undefined, { pin: "dispatch-R" });
    stopped.abort();
    expect(await reading).toBe(false);
    const turn = await sent;
    expect(turn).toMatch(/^[0-9a-f]{40}$/);
    expect(userGit(shadow, "ls-tree", "-r", "--name-only", turn!).trim().split("\n")).toHaveLength(200);
    expect(existsSync(join(shadow, ".git", "index.lock"))).toBe(false);
    await release(bot, cwd, "dispatch-R");
    expect(await prime(bot, homedir())).toBe(false);
    expect(await prime(bot, join(cwd, "missing"))).toBe(false);
  });

  it("puts a new folder's files into a pack, so the first snapshot leaves nothing to collect", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    for (let n = 0; n < 300; n += 1) writeFileSync(join(cwd, `file${n}.txt`), `file ${n} `.repeat(40));
    const first = await snapshot(bot, cwd, "first turn");
    await drain(bot, cwd);
    const counted = userGit(shadow, "count-objects", "-v");
    expect(Number(/^in-pack: (\d+)$/m.exec(counted)?.[1])).toBeGreaterThanOrEqual(300);
    expect(Number(/^count: (\d+)$/m.exec(counted)?.[1])).toBeLessThan(20);
    expect(userGit(shadow, "show", `${first}:file299.txt`)).toBe("file 299 ".repeat(40));
    // Later edits go in as single objects again.
    writeFileSync(join(cwd, "file0.txt"), "edited");
    const second = await snapshot(bot, cwd, "second turn");
    expect(userGit(shadow, "show", `${second}:file0.txt`)).toBe("edited");
    expect(Number(/^packs: (\d+)$/m.exec(userGit(shadow, "count-objects", "-v"))?.[1])).toBe(1);
  });

  it("drops pack files an interrupted repack left behind, and keeps one a git is still writing", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "kept");
    await snapshot(bot, cwd, "before the leftover");
    const pack = join(shadow, ".git", "objects", "pack");
    mkdirSync(pack, { recursive: true });
    const stale = join(pack, "tmp_pack_dead");
    const fresh = join(pack, "tmp_pack_live");
    const real = join(pack, "pack-kept.pack");
    writeFileSync(stale, "leftover");
    writeFileSync(fresh, "in progress");
    writeFileSync(real, "kept pack");
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(stale, old, old);
    writeFileSync(join(cwd, "a.txt"), "next");
    const turn = await snapshot(bot, cwd, "after the leftover");
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(fresh, "utf8")).toBe("in progress");
    expect(readFileSync(real, "utf8")).toBe("kept pack");
    expect(userGit(shadow, "show", `${turn}:a.txt`)).toBe("next");
  });

  it("leaves installers and disk images out of the snapshot by default", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "app.apk"), "installer");
    writeFileSync(join(cwd, "tool.exe"), "installer");
    writeFileSync(join(cwd, "disk.qcow2"), "image");
    writeFileSync(join(cwd, "notes.txt"), "kept");
    const turn = await snapshot(bot, cwd, "turn");
    expect(userGit(shadowOf(bot, cwd), "ls-tree", "-r", "--name-only", turn!)).toBe("notes.txt\n");
  });
});

describe("a restart in the middle of a snapshot", () => {
  it("finds the index locked by the git it cut off, and checkpoints the next turns on a copy", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "before the restart");
    writeFileSync(join(cwd, "b.txt"), "kept");
    await snapshot(bot, cwd, "turn X");
    // What a git that was killed, or is still running after its server died, leaves on the index.
    writeFileSync(join(shadow, ".git", "index.lock"), "");
    for (const round of ["first start", "second start"]) {
      vi.resetModules();
      const fresh = await import("./checkpoints.ts");
      writeFileSync(join(cwd, "a.txt"), round);
      const turn = await fresh.snapshot(bot, cwd, round, undefined, { pin: `dispatch-${round}` });
      expect(turn).toMatch(/^[0-9a-f]{40}$/);
      expect(userGit(shadow, "show", `${turn}:a.txt`)).toBe(round);
      expect(userGit(shadow, "show", `${turn}:b.txt`)).toBe("kept");
      writeFileSync(join(cwd, "b.txt"), `edited after ${round}`);
      expect(await fresh.diffWorkingTree(bot, cwd, turn!)).toEqual({ changed: ["b.txt"], added: [], deleted: [] });
      writeFileSync(join(cwd, "b.txt"), "kept");
      await fresh.release(bot, cwd, `dispatch-${round}`);
    }
    // The lock was never this process's to remove; the index it guards is no longer anyone's, and git's own check passes.
    expect(existsSync(join(shadow, ".git", "index.lock"))).toBe(true);
    expect(existsSync(join(shadow, ".git", "index"))).toBe(false);
    expect(() => userGit(shadow, "fsck", "--connectivity-only", "--no-dangling")).not.toThrow();
  });

  it("sweeps pack temps the process before it left behind, even when no snapshot runs", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    await snapshot(bot, cwd, "turn X");
    const pack = join(shadow, ".git", "objects", "pack");
    mkdirSync(pack, { recursive: true });
    const stale = join(pack, "tmp_pack_dead");
    writeFileSync(stale, "leftover");
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(stale, old, old);
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    await fresh.prime(bot, cwd);
    expect(existsSync(stale)).toBe(false);
  });

  it("finds a shadow git never finished making, and makes it again", async () => {
    const { bot, cwd } = workspace();
    const other = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    writeFileSync(join(other.cwd, "a.txt"), "one");
    // What `git init` leaves when it is ended while writing its config.
    mkdirSync(join(shadow, ".git", "refs"), { recursive: true });
    writeFileSync(join(shadow, ".git", "config"), "[core]\n");
    writeFileSync(join(shadow, ".git", "config.lock"), "[core]\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await snapshot(bot, cwd, "first turn", undefined, { pin: "dispatch-H" });
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(userGit(shadow, "show", `${first}:a.txt`)).toBe("one");
    expect(await snapshot(bot, other.cwd, "the same bot elsewhere")).toMatch(/^[0-9a-f]{40}$/);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    await release(bot, cwd, "dispatch-H");
  });

  it("checkpoints a folder's first turn whenever the read-ahead before it was stopped", async () => {
    for (let delay = 0; delay < 24; delay += 2) {
      const { bot, cwd } = workspace();
      for (let n = 0; n < 30; n += 1) writeFileSync(join(cwd, `file${n}.txt`), `file ${n}`);
      const stopped = new AbortController();
      const reading = prime(bot, cwd, stopped.signal);
      setTimeout(() => stopped.abort(), delay);
      await reading;
      const first = await snapshot(bot, cwd, "first turn");
      expect(first, `stopped after ${delay} ms`).toMatch(/^[0-9a-f]{40}$/);
      expect(userGit(shadowOf(bot, cwd), "ls-tree", "-r", "--name-only", first!).trim().split("\n")).toHaveLength(30);
    }
  }, 60_000);

  it("clears the locks a git ended by force left on the shadow's refs and config, once they are too old to be held", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    const leaked = await snapshot(bot, cwd, "turn X", undefined, { pin: "dispatch-X" });
    await drain(bot, cwd);
    userGit(shadow, "pack-refs", "--all", "--prune");
    const locks = ["HEAD.lock", join("refs", "heads", "main.lock"), "packed-refs.lock", "config.lock"];
    const longAgo = new Date(Date.now() - 60_000);
    for (const lock of locks) {
      writeFileSync(join(shadow, ".git", lock), "");
      utimesSync(join(shadow, ".git", lock), longAgo, longAgo);
    }
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(join(cwd, "a.txt"), "next start");
    const next = await fresh.snapshot(bot, cwd, "turn Y", undefined, { pin: "dispatch-Y" });
    expect(locks.filter((lock) => existsSync(join(shadow, ".git", lock)))).toEqual([]);
    expect(next).toMatch(/^[0-9a-f]{40}$/);
    // The pin the last process left was swept, and this turn's pin is released.
    expect(userGit(shadow, "for-each-ref", "--format=%(objectname)", "refs/omb-live/").trim()).toBe(next);
    expect(next).not.toBe(leaked);
    await fresh.release(bot, cwd, "dispatch-Y");
    expect(userGit(shadow, "for-each-ref", "refs/omb-live/").trim()).toBe("");
    expect(locks.filter((lock) => existsSync(join(shadow, ".git", lock)))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  }, 60_000);

  it("writes nothing while a collection its last server left running could still prune it", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    await snapshot(bot, cwd, "turn X");
    await drain(bot, cwd);
    // A collection that prunes everything unreachable up to this second was running when the server died.
    const pruning = Math.floor(Date.now() / 1000);
    writeFileSync(join(shadow, ".git", "omb-collecting"), String(pruning));
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    writeFileSync(join(cwd, "a.txt"), "next start");
    const next = await fresh.snapshot(bot, cwd, "turn Y");
    const blob = userGit(shadow, "rev-parse", `${next}:a.txt`).trim();
    const written = statSync(join(shadow, ".git", "objects", blob.slice(0, 2), blob.slice(2))).mtimeMs;
    expect(Math.floor(written / 1000)).toBeGreaterThan(pruning);
    expect(readFileSync(join(shadow, ".git", "omb-collecting"), "utf8"), "owed, and none running").toBe("0");
    // That collection, ending now, takes nothing written since: not even what no snapshot names yet.
    writeFileSync(join(cwd, "staged.txt"), "read ahead, in no snapshot yet");
    const unnamed = userGit(shadow, "hash-object", "-w", join(cwd, "staged.txt")).trim();
    userGit(shadow, "gc", "--quiet", `--prune=${pruning}`);
    expect(userGit(shadow, "cat-file", "-p", unnamed)).toBe("read ahead, in no snapshot yet");
    expect(userGit(shadow, "show", `${next}:a.txt`)).toBe("next start");
  });

  it("keeps a shadow whose snapshots sit on a branch of another name", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    const kept = await snapshot(bot, cwd, "turn X");
    await drain(bot, cwd);
    userGit(shadow, "branch", "-m", "main", "trunk");
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    expect(await fresh.snapshot(bot, cwd, "turn Y")).toBe(kept);
    expect(userGit(shadow, "show", `${kept}:a.txt`)).toBe("one");
  });

  it("reads the folder again when the index names an object the shadow has lost", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "one");
    writeFileSync(join(cwd, "b.txt"), "kept");
    const before = await snapshot(bot, cwd, "turn X");
    await drain(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "staged, then pruned");
    // Older than the index, so git takes the staged entry as current and does not write the file's object again.
    const earlier = new Date(Date.now() - 60_000);
    utimesSync(join(cwd, "a.txt"), earlier, earlier);
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: ["a.txt"], added: [], deleted: [] });
    const lost = userGit(cwd, "hash-object", join(cwd, "a.txt")).trim();
    rmSync(join(shadow, ".git", "objects", lost.slice(0, 2), lost.slice(2)));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = await snapshot(bot, cwd, "turn Y");
    expect(next).toMatch(/^[0-9a-f]{40}$/);
    expect(userGit(shadow, "show", `${next}:a.txt`)).toBe("staged, then pruned");
    expect(userGit(shadow, "show", `${next}:b.txt`)).toBe("kept");
    expect(() => userGit(shadow, "fsck", "--connectivity-only", "--no-dangling", next!)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("a collection cut short", () => {
  it("by the next turn's snapshot leaves HEAD, the running turn's commit and every object they need readable", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    for (let d = 0; d < 20; d += 1) {
      mkdirSync(join(cwd, `dir${d}`));
      for (let f = 0; f < 50; f += 1) writeFileSync(join(cwd, `dir${d}`, `file${f}.txt`), `dir ${d} file ${f}\n`.repeat(20));
    }
    const running = await snapshot(bot, cwd, "a turn still running", undefined, { pin: "dispatch-S" });
    let last: string | null = null;
    for (let turn = 0; turn < 2; turn += 1) {
      if (turn === 1) makeCollectionDue(bot, cwd);
      for (let f = 0; f < 50; f += 1) writeFileSync(join(cwd, "dir0", `file${f}.txt`), `turn ${turn} file ${f}\n`.repeat(20));
      last = await snapshot(bot, cwd, `churn ${turn}`);
    }
    // The settled diff lets the collection start; the next message arrives while it runs.
    await diffWorkingTree(bot, cwd, last!);
    writeFileSync(join(cwd, "dir1", "file0.txt"), "the next turn's folder");
    const next = await snapshot(bot, cwd, "next turn", undefined, { pin: "dispatch-T" });
    expect(userGit(shadow, "rev-parse", "HEAD").trim()).toBe(next);
    expect(userGit(shadow, "show", `${next}:dir1/file0.txt`)).toBe("the next turn's folder");
    expect(userGit(shadow, "show", `${running}:dir0/file0.txt`)).toBe("dir 0 file 0\n".repeat(20));
    expect(() => userGit(shadow, "fsck", "--connectivity-only", "--no-dangling")).not.toThrow();
    expect(await diffWorkingTree(bot, cwd, next!)).toEqual({ changed: [], added: [], deleted: [] });
    await release(bot, cwd, "dispatch-T");
    await drain(bot, cwd);
    // The collection ran to its end behind that turn: the running turn's commit is still held by its pin.
    expect(userGit(shadow, "show", `${running}:dir0/file0.txt`)).toBe("dir 0 file 0\n".repeat(20));
    expect(() => userGit(shadow, "cat-file", "-e", `${last}^{commit}`)).toThrow();
    expect(() => userGit(shadow, "fsck", "--connectivity-only", "--no-dangling")).not.toThrow();
    await release(bot, cwd, "dispatch-S");
  }, hostTimeout(90_000));
});

describe("shared workspace serialization", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("serializes heavy work on the same canonical folder while running distinct folders concurrently", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "omb-ckpt-wt-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "omb-ckpt-wt-b-"));
    scratchDirs.push(dirA, dirB);
    const sameVariant = process.platform === "win32" ? dirA.toUpperCase() : dirA;

    let activeSame = 0;
    let maxSame = 0;
    await Promise.all([
      serializeWorktree(dirA, undefined, async () => {
        activeSame += 1;
        maxSame = Math.max(maxSame, activeSame);
        await pause(25);
        activeSame -= 1;
      }),
      serializeWorktree(sameVariant, undefined, async () => {
        activeSame += 1;
        maxSame = Math.max(maxSame, activeSame);
        await pause(25);
        activeSame -= 1;
      }),
    ]);
    expect(maxSame).toBe(1);

    let activeAcross = 0;
    let maxAcross = 0;
    await Promise.all([
      serializeWorktree(dirA, undefined, async () => {
        activeAcross += 1;
        maxAcross = Math.max(maxAcross, activeAcross);
        await pause(40);
        activeAcross -= 1;
      }),
      serializeWorktree(dirB, undefined, async () => {
        activeAcross += 1;
        maxAcross = Math.max(maxAcross, activeAcross);
        await pause(40);
        activeAcross -= 1;
      }),
    ]);
    expect(maxAcross).toBe(2);
  });

  it("rejects an aborted queued waiter without running it while keeping queue order for later waiters", async () => {
    const { cwd } = workspace();
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const events: string[] = [];
    let abortedRan = false;
    const ac = new AbortController();

    const first = serializeWorktree(cwd, undefined, async () => {
      events.push("first-start");
      await holdFirst;
      events.push("first-end");
    });
    const second = serializeWorktree(cwd, ac.signal, async () => {
      abortedRan = true;
    });
    const third = serializeWorktree(cwd, undefined, async () => {
      events.push("third");
    });

    await pause(10);
    ac.abort(new Error("cancelled"));
    await expect(second).rejects.toThrow("cancelled");
    expect(abortedRan).toBe(false);
    expect(events).toEqual(["first-start"]);

    releaseFirst();
    await Promise.all([first, third]);
    expect(events).toEqual(["first-start", "first-end", "third"]);
  });

  it("takes concurrent snapshots from multiple bots sharing the same workspace without contention errors", async () => {
    const { cwd } = workspace();
    writeFileSync(join(cwd, "shared.txt"), "hello shared workspace");
    const [hashA, hashB] = await Promise.all([
      snapshot("ckpt-shared-bot-a", cwd, "turn-a"),
      snapshot("ckpt-shared-bot-b", cwd, "turn-b"),
    ]);
    expect(hashA).toMatch(/^[0-9a-f]{40}$/);
    expect(hashB).toMatch(/^[0-9a-f]{40}$/);
  });

  it("keeps yielded sibling collections paused until all overlapping foreground ops finish", () => {
    const { cwd } = workspace();
    const shadowA = shadowOf("overlap-bot-a", cwd);
    const shadowB = shadowOf("overlap-bot-b", cwd);
    const shadowC = shadowOf("overlap-bot-c", cwd);
    let aborted = 0;
    trackCollection(shadowC, cwd);
    try {
      yieldSiblings(shadowA, cwd, (other) => {
        if (other !== shadowC) return false;
        aborted += 1;
        return true;
      });
      // Overlapping foreground op B starts before A finishes; A releasing must keep C paused for B.
      yieldSiblings(shadowB, cwd, () => false);
      expect(aborted).toBe(1);
      expect(takeYielded(cwd)).toEqual([]);
      expect(takeYielded(cwd)).toEqual([shadowC]);
    } finally {
      untrackCollection(shadowC);
    }
  });

  it("drops pending sibling resumes for a quiescing bot and ignores already-aborted collections", () => {
    const { cwd } = workspace();
    const shadowA = shadowOf("quiet-bot-a", cwd);
    const shadowB = shadowOf("quiet-bot-b", cwd);
    const shadowC = shadowOf("quiet-bot-c", cwd);
    trackCollection(shadowB, cwd);
    trackCollection(shadowC, cwd);
    try {
      const live = new Set([shadowB, shadowC]);
      yieldSiblings(shadowA, cwd, (other) => {
        if (!live.has(other)) return false;
        live.delete(other);
        return true;
      });
      // quiet(quiet-bot-b) aborts B and clears any pending resume before draining tails.
      dropYielded((shadow) => shadow === shadowB);
      expect(takeYielded(cwd)).toEqual([shadowC]);

      // Subsequent yield must not re-record B since its controller is already aborted (abort returns false).
      yieldSiblings(shadowA, cwd, (other) => live.has(other));
      expect(takeYielded(cwd)).toEqual([]);
    } finally {
      untrackCollection(shadowB);
      untrackCollection(shadowC);
    }
  });

  it("defers pending collection admission while foreground ops hold the workspace and resumes on release", async () => {
    const { bot, cwd: rawCwd } = workspace();
    const cwd = realpathSync(rawCwd);
    const shadowB = shadowOf("fg-hold-bot-b", cwd);
    const shadowC = shadowOf(bot, cwd);
    expect(deferYielded(shadowC, cwd)).toBe(false);

    // A pinned turn of bot C holds a collection, which becomes pending on release().
    writeFileSync(join(cwd, "f.txt"), "initial");
    const oldCommit = await snapshot(bot, cwd, "old commit");
    makeCollectionDue(bot, cwd);
    writeFileSync(join(cwd, "f.txt"), "turn");
    await snapshot(bot, cwd, "turn", undefined, { pin: "pin-c" });
    await drain(bot, cwd);

    // Hold the worktree queue briefly so bot B's snapshot holds foreground while C calls release().
    let releaseQueue!: () => void;
    const heldQueue = new Promise<void>((resolve) => { releaseQueue = resolve; });
    const blocker = serializeWorktree(cwd, undefined, () => heldQueue);
    const snapB = snapshot("fg-hold-bot-b", cwd, "b-turn");
    while (!hasForeground(cwd)) await pause(5);

    await release(bot, cwd, "pin-c");
    await drain(bot, cwd);
    // Collection must stay deferred while B holds foreground so oldCommit remains reachable.
    expect(() => userGit(shadowC, "cat-file", "-e", `${oldCommit}^{commit}`)).not.toThrow();

    releaseQueue();
    await Promise.all([blocker, snapB]);
    // Releasing B's foreground hold resumes C's deferred collection and prunes oldCommit.
    await drain(bot, cwd);
    expect(() => userGit(shadowC, "cat-file", "-e", `${oldCommit}^{commit}`)).toThrow();

    // Verify quiet(bot) also clears deferred collections and blocks re-admission under foreground holds.
    yieldSiblings(shadowB, cwd, () => false);
    writeFileSync(join(cwd, "f.txt"), "after");
    await snapshot(bot, cwd, "after", undefined, { pin: "pin-c2" });
    await release(bot, cwd, "pin-c2");
    await quiet(bot);
    expect(takeYielded(cwd)).toEqual([]);
  }, 60_000);
});

describe("keep and putBack", () => {
  const keptRefs = (bot: string, cwd: string) => userGit(shadowOf(bot, cwd), "for-each-ref", "--format=%(refname)", "refs/omb-keep/").split("\n").filter(Boolean);

  it("puts a turn's files back as before it: changed and deleted files return, added ones go, and it can be undone", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "edited.txt"), "before");
    writeFileSync(join(cwd, "removed.txt"), "keep me");
    mkdirSync(join(cwd, "dir"));
    writeFileSync(join(cwd, "dir", "nested.txt"), "nested before");
    const before = await snapshot(bot, cwd, "turn", undefined, { pin: "turn-1" });
    writeFileSync(join(cwd, "edited.txt"), "after");
    rmSync(join(cwd, "removed.txt"));
    writeFileSync(join(cwd, "added.txt"), "new");
    writeFileSync(join(cwd, "dir", "nested.txt"), "nested after");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    await release(bot, cwd, "turn-1");
    expect(await isKept(bot, "turn-1")).toBe(true);

    expect(await putBack(bot, "turn-1", "undo-1", ["edited.txt", "removed.txt", "added.txt", "dir/nested.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "edited.txt"), "utf8")).toBe("before");
    expect(readFileSync(join(cwd, "removed.txt"), "utf8")).toBe("keep me");
    expect(readFileSync(join(cwd, "dir", "nested.txt"), "utf8")).toBe("nested before");
    expect(existsSync(join(cwd, "added.txt"))).toBe(false);

    expect(await putBack(bot, "undo-1", "undo-2", ["edited.txt", "removed.txt", "added.txt", "dir/nested.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "edited.txt"), "utf8")).toBe("after");
    expect(existsSync(join(cwd, "removed.txt"))).toBe(false);
    expect(readFileSync(join(cwd, "added.txt"), "utf8")).toBe("new");
    expect(readFileSync(join(cwd, "dir", "nested.txt"), "utf8")).toBe("nested after");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
  });

  it("keeps the version through collections, where an unkept pin's commit is pruned", async () => {
    const { bot, cwd } = workspace();
    const shadow = shadowOf(bot, cwd);
    writeFileSync(join(cwd, "a.txt"), "before");
    const before = await snapshot(bot, cwd, "turn", undefined, { pin: "turn-1" });
    writeFileSync(join(cwd, "a.txt"), "after");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    await release(bot, cwd, "turn-1");
    await churnUntilCollected(bot, cwd);
    expect(() => userGit(shadow, "cat-file", "-e", `${before}^{commit}`)).not.toThrow();
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("before");
    expect(existsSync(join(cwd, "churn.txt"))).toBe(true);
  }, process.platform === "win32" ? 60_000 : 20_000);

  it("never touches ignored files or a nested repo's own files", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, ".gitignore"), "secret.txt\n");
    writeFileSync(join(cwd, "a.txt"), "before");
    const nested = join(cwd, "lib");
    mkdirSync(nested);
    userGit(nested, "init");
    writeFileSync(join(nested, "inner.txt"), "inner");
    userGit(nested, "add", "-A");
    userGit(nested, "commit", "-m", "inner commit");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "after");
    writeFileSync(join(cwd, "secret.txt"), "written during the turn");
    writeFileSync(join(nested, "inner.txt"), "inner edited");
    writeFileSync(join(nested, "more.txt"), "inner added");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt", "secret.txt", "lib", "lib/inner.txt", "lib/more.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("before");
    expect(readFileSync(join(cwd, "secret.txt"), "utf8")).toBe("written during the turn");
    expect(readFileSync(join(nested, "inner.txt"), "utf8")).toBe("inner edited");
    expect(readFileSync(join(nested, "more.txt"), "utf8")).toBe("inner added");
  });

  it("keeps at most KEEP_PER_FOLDER versions, none older than KEEP_MS, and says when one is gone", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const hash = await snapshot(bot, cwd, "turn");
    const start = 1_800_000_000_000;
    for (let i = 0; i < KEEP_PER_FOLDER + 2; i += 1) expect(await keep(bot, cwd, `turn-${i}`, hash!, () => start + i)).toBe(true);
    expect(keptRefs(bot, cwd)).toHaveLength(KEEP_PER_FOLDER);
    const then = () => start + KEEP_PER_FOLDER + 2;
    expect(await isKept(bot, "turn-0", then)).toBe(false);
    expect(await isKept(bot, "turn-1", then)).toBe(false);
    expect(await isKept(bot, "turn-2", then)).toBe(true);
    expect(await putBack(bot, "turn-0", "undo", ["a.txt"], { now: then })).toEqual({ ok: false, reason: "gone" });

    expect(await keep(bot, cwd, "later", hash!, () => start + KEEP_MS + 1_000)).toBe(true);
    expect(keptRefs(bot, cwd)).toHaveLength(1);
    expect(await isKept(bot, "later", () => start + KEEP_MS + 1_000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("puts back a file whose name holds a tab", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a\tb.txt"), "before");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a\tb.txt"), "after");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "undo-1", ["a\tb.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a\tb.txt"), "utf8")).toBe("before");
  });

  it("leaves a path inside a repo made since the turn alone", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "before");
    mkdirSync(join(cwd, "lib"));
    writeFileSync(join(cwd, "lib", "old.txt"), "old");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "after");
    rmSync(join(cwd, "lib", "old.txt"));
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    userGit(join(cwd, "lib"), "init");
    writeFileSync(join(cwd, "lib", "inner.txt"), "inner");
    userGit(join(cwd, "lib"), "add", "-A");
    userGit(join(cwd, "lib"), "commit", "-m", "inner commit");
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt", "lib/old.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("before");
    expect(existsSync(join(cwd, "lib", "old.txt"))).toBe(false);
  });

  it("brings back a deleted file only while it is not ignored", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "A");
    writeFileSync(join(cwd, "b.txt"), "B");
    const before = await snapshot(bot, cwd, "turn");
    rmSync(join(cwd, "a.txt"));
    rmSync(join(cwd, "b.txt"));
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    writeFileSync(join(cwd, ".gitignore"), "a.txt\n");
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt", "b.txt"])).toEqual({ ok: true });
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("B");
  });

  it.skipIf(process.platform === "win32")("skips a deleted file that now sits under a link and still puts the rest back", async () => {
    const { bot, cwd } = workspace();
    mkdirSync(join(cwd, "lib"));
    writeFileSync(join(cwd, "lib", "old.txt"), "old");
    writeFileSync(join(cwd, "a.txt"), "A");
    const before = await snapshot(bot, cwd, "turn");
    rmSync(join(cwd, "lib"), { recursive: true });
    mkdirSync(join(cwd, "other"));
    symlinkSync("other", join(cwd, "lib"));
    writeFileSync(join(cwd, "a.txt"), "B");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "undo-1", ["lib/old.txt", "a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("A");
    expect(existsSync(join(cwd, "other", "old.txt"))).toBe(false);
  });

  it("leaves a file swapped for a folder, or a folder for a file, as it is with everything under it", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "A");
    mkdirSync(join(cwd, "d"));
    writeFileSync(join(cwd, "d", "x.txt"), "X");
    writeFileSync(join(cwd, "b.txt"), "B1");
    const before = await snapshot(bot, cwd, "turn");
    rmSync(join(cwd, "a.txt"));
    mkdirSync(join(cwd, "a.txt"));
    writeFileSync(join(cwd, "a.txt", "child.txt"), "child");
    rmSync(join(cwd, "d"), { recursive: true });
    writeFileSync(join(cwd, "d"), "now a file");
    writeFileSync(join(cwd, "b.txt"), "B2");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt", "a.txt/child.txt", "d/x.txt", "d", "b.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt", "child.txt"), "utf8")).toBe("child");
    expect(readFileSync(join(cwd, "d"), "utf8")).toBe("now a file");
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("B1");
  });

  it("puts back on Undo only the files the put-back changed", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "A");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "B");
    writeFileSync(join(cwd, ".gitignore"), "n.txt\n");
    writeFileSync(join(cwd, "n.txt"), "new");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "turn-1-undo", ["a.txt", "n.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("A");
    rmSync(join(cwd, ".gitignore"));
    expect(await putBack(bot, "turn-1-undo", "turn-1-redo", ["a.txt", "n.txt"], { replaceUndo: true, dropSource: true })).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("B");
    expect(readFileSync(join(cwd, "n.txt"), "utf8")).toBe("new");
  });

  it("answers gone when the kept version expires while the put-back waits for the folder", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "A");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "B");
    const start = Date.now();
    expect(await keep(bot, cwd, "turn-1", before!, () => start)).toBe(true);
    const clock = [start + KEEP_MS];
    expect(await putBack(bot, "turn-1", "undo-1", ["a.txt"], { now: () => clock.shift() ?? start + KEEP_MS + 1 })).toEqual({ ok: false, reason: "gone" });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("B");
  });

  it("keeps the first undo version across a retry, leaves the turn's version for Undo, and changes nothing while busy", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "A");
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "B");
    expect(await keep(bot, cwd, "turn-1", before!)).toBe(true);
    expect(await putBack(bot, "turn-1", "turn-1-undo", ["a.txt"], { idle: () => false })).toEqual({ ok: false, reason: "busy" });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("B");
    expect(await putBack(bot, "turn-1", "turn-1-undo", ["a.txt"])).toEqual({ ok: true });
    writeFileSync(join(cwd, "a.txt"), "half put back");
    expect(await putBack(bot, "turn-1", "turn-1-undo", ["a.txt"])).toEqual({ ok: true });
    writeFileSync(join(cwd, "a.txt"), "C");
    expect(await putBack(bot, "turn-1-undo", "turn-1-redo", ["a.txt"], { replaceUndo: true, dropSource: true })).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("B");
    expect(await isKept(bot, "turn-1-undo")).toBe(false);
    expect(await putBack(bot, "turn-1", "turn-1-undo", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("A");
  });

  it("gives up keeping when the shadow stays busy, so the end of a turn is never held up", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one");
    const hash = await snapshot(bot, cwd, "turn");
    let free!: () => void, started!: () => void;
    const holding = new Promise<void>((resolve) => { started = resolve; });
    const held = serialize(shadowOf(bot, cwd), () => new Promise<void>((resolve) => { free = resolve; started(); }));
    // The shadow's queue may still be finishing the snapshot: the hold must have begun before keep waits behind it.
    await holding;
    expect(await keep(bot, cwd, "turn-1", hash!, Date.now, 50)).toBe(false);
    free();
    await held;
  });

  it("keeps only a whole list of short, nameable paths from a turn that had its folder to itself", () => {
    const files = (paths: string[]) => ({ changed: paths, added: [], deleted: [] });
    expect(keepable(files(["a.txt"]), false)).toBe(true);
    expect(keepable(files(["a.txt"]), true)).toBe(false);
    expect(keepable(files([]), false)).toBe(false);
    expect(keepable(files(["a\nb.txt"]), false)).toBe(false);
    expect(keepable(files(["a.txt\r"]), false)).toBe(false);
    expect(keepable(files(["x".repeat(513)]), false)).toBe(false);
    expect(keepable(files(Array.from({ length: 21 }, (_, index) => `${index}.txt`)), false)).toBe(false);
  });

  it("refuses what it cannot keep: no shadow yet, a bad hash, a protected folder", async () => {
    const { bot, cwd } = workspace();
    expect(await keep(bot, cwd, "turn-1", "0".repeat(40))).toBe(false);
    expect(await putBack(bot, "turn-1", "undo", ["a.txt"])).toEqual({ ok: false, reason: "gone" });
    await snapshot(bot, cwd, "turn");
    expect(await keep(bot, cwd, "turn-1", "not-a-hash")).toBe(false);
    expect(await keep(bot, homedir(), "turn-1", "0".repeat(40))).toBe(false);
    expect(await isKept(bot, "turn-1")).toBe(false);
  });

  it("ignores a shadow whose recorded folder is not the folder it belongs to", async () => {
    const { bot, cwd } = workspace();
    const other = workspace().cwd;
    writeFileSync(join(cwd, "a.txt"), "one");
    const hash = await snapshot(bot, cwd, "turn");
    expect(await keep(bot, cwd, "turn-1", hash!)).toBe(true);
    writeFileSync(join(shadowOf(bot, cwd), "folder"), realpathSync(other));
    expect(await isKept(bot, "turn-1")).toBe(false);
    expect(await putBack(bot, "turn-1", "undo", ["a.txt"])).toEqual({ ok: false, reason: "gone" });
  });
});
