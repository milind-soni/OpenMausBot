import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { arrivingDir, place, staged, thereFacts } from "./place.ts";
import { CODE_LIMITS, readProject } from "./project.ts";
import { BOT, carry, commit, digest, put, repository, run, state, stays, temporary } from "./testing.ts";

// Each trip starts Git some sixty times, which a busy Windows runner takes its time over.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
const WINDOWS = process.platform === "win32";
let at: ReturnType<typeof temporary>, src: string, dataDir: string;
beforeEach(() => { at = temporary(); src = repository(join(at.root, "project")); dataDir = at.folder("data"); });
afterEach(() => at.remove());

/** The commands that would leave a file behind had a program of the repository's run. */
const marker = () => join(at.root, "ran");
const program = () => { const file = join(at.root, "program.sh"); writeFileSync(file, `#!/bin/sh\necho ran >> '${marker()}'\ncat\n`); chmodSync(file, 0o755); return file.replaceAll("\\", "/"); };

describe("a project on the move", () => {
  it("arrives with its commit, branch, staged, edited, new, deleted, renamed, executable and binary files as they were", async () => {
    put(src, "both.txt", "committed\n");
    put(src, "script.sh", "#!/bin/sh\n");
    commit(src, "second");
    put(src, "both.txt", "staged\n");
    run(src, "add", "both.txt");
    put(src, "both.txt", "staged\nthen edited\n");
    rmSync(join(src, "gone.txt"));
    run(src, "mv", "old/name.txt", "old/other.txt");
    put(src, "new/folder/file.txt", "new\n");
    put(src, "picture.bin", Buffer.from([9, 0, 13, 10, 200]));
    put(src, "naïve – ü.txt", "a name of more than ASCII\n");
    if (!WINDOWS) { chmodSync(join(src, "script.sh"), 0o755); put(src, "tool", "#!/bin/sh\n", 0o755); symlinkSync("a.txt", join(src, "link")); }
    const was = state(src), before = digest(src);
    const { folder, how } = await carry({ from: src, dataDir });
    expect(digest(src)).toBe(before);
    expect(how).toBe("own");
    expect(folder).toBe(join(dataDir, "workspaces", BOT, "moved-projects", "project"));
    expect(state(folder)).toEqual(was);
    expect(readFileSync(join(folder, "both.txt"), "utf8")).toBe("staged\nthen edited\n");
    expect(readFileSync(join(folder, "picture.bin"))).toEqual(Buffer.from([9, 0, 13, 10, 200]));
    expect(existsSync(join(folder, "gone.txt"))).toBe(false);
    if (!WINDOWS) {
      expect(lstatSync(join(folder, "script.sh")).mode & 0o111).not.toBe(0);
      expect(lstatSync(join(folder, "tool")).mode & 0o111).not.toBe(0);
      expect(readlinkSync(join(folder, "link"))).toBe("a.txt");
    }
    expect(run(folder, "log", "--format=%s")).toBe("second\nfirst\n");
    expect(run(folder, "fsck")).not.toMatch(/missing|broken|error/u);
  });

  it("arrives at a commit on no branch, and keeps the bot's folder inside the project", async () => {
    put(src, "packages/app/index.ts", "export {};\n");
    commit(src);
    run(src, "checkout", "-q", "--detach");
    const { folder } = await carry({ from: join(src, "packages", "app"), dataDir });
    expect(folder.endsWith(join("project", "packages", "app"))).toBe(true);
    expect(state(folder)).toEqual(state(join(src, "packages", "app")));
  });

  it("comes from a worktree of another checkout", async () => {
    const tree = join(at.root, "tree");
    run(src, "worktree", "add", "-q", "-b", "side", tree);
    put(tree, "a.txt", "in the worktree\n");
    const before = digest(src), { folder } = await carry({ from: tree, dataDir });
    expect(digest(src)).toBe(before);
    expect(state(folder)).toEqual(state(tree));
  });

  it("goes to a free name beside a folder already there, which stays as it is", async () => {
    const mine = join(dataDir, "workspaces", BOT, "moved-projects", "project");
    repository(mine);
    const before = digest(mine), { folder } = await carry({ from: src, dataDir });
    expect(basename(folder)).toBe("project-2");
    expect(digest(mine)).toBe(before);
  });

  it("keeps the address of a remote without what signs in to it, and its upstream", async () => {
    const origin = join(at.root, "origin.git");
    run(at.root, "clone", "-q", "--bare", src, origin);
    run(src, "remote", "add", "origin", origin);
    run(src, "fetch", "-q", "origin");
    run(src, "branch", "-q", "--set-upstream-to=origin/main");
    run(src, "remote", "set-url", "origin", "https://someone:s3cret@example.com/team/project.git?token=s3cret");
    run(src, "remote", "add", "local", origin);
    run(src, "config", "http.https://example.com/.extraheader", "Authorization: s3cret");
    run(src, "config", "alias.x", "!touch x");
    put(src, "a.txt", "ahead\n");
    commit(src);
    const { folder } = await carry({ from: src, dataDir });
    expect(run(folder, "remote", "-v")).toBe("origin\thttps://example.com/team/project.git (fetch)\norigin\thttps://example.com/team/project.git (push)\n");
    expect(run(folder, "status", "-sb").split("\n")[0]).toBe("## main...origin/main [ahead 1]");
    const config = readFileSync(join(folder, ".git", "config"), "utf8");
    expect(config).not.toMatch(/s3cret|alias|extraheader/iu);
  });

  it("cuts a history too large to carry where a remote has it, and refuses one no remote has", async () => {
    for (let n = 0; n < 4; n++) { put(src, "large.bin", randomBytes(100_000)); commit(src, `large ${n}`); }
    put(src, "large.bin", "small now\n");
    const shared = commit(src, "small");
    const limits = { ...CODE_LIMITS, pack: 100_000 };
    expect(await stays({ from: src, dataDir, limits })).toBe("tooLarge");
    run(src, "remote", "add", "origin", "https://example.com/x.git");
    run(src, "update-ref", "refs/remotes/origin/main", shared);
    put(src, "a.txt", "unpushed\n");
    commit(src, "unpushed");
    const { folder } = await carry({ from: src, dataDir, limits });
    expect(run(folder, "log", "--format=%s")).toBe("unpushed\nsmall\n");
    expect(state(folder)).toEqual(state(src));
    expect(run(folder, "fsck")).not.toMatch(/missing|broken|error/u);
    // The current commit itself is on a remote.
    run(src, "update-ref", "refs/remotes/origin/main", "HEAD");
    const again = await carry({ from: src, dataDir, limits });
    expect(run(again.folder, "log", "--format=%s")).toBe("unpushed\n");
  });

  it("ends an edited file's lines as its project had them", async () => {
    put(src, "dos.txt", "one\r\ntwo\r\n");
    commit(src);
    run(src, "config", "core.autocrlf", "true");
    put(src, "dos.txt", "one\r\ntwo\r\nthree\r\n");
    const { folder } = await carry({ from: src, dataDir });
    expect(readFileSync(join(folder, "dos.txt"), "utf8")).toBe("one\r\ntwo\r\nthree\r\n");
    expect(run(folder, "diff", "--numstat")).toBe("1\t0\tdos.txt\n");
  });

  it("has line endings where it arrives as Git there writes them, and none of them as a change", async () => {
    run(src, "config", "core.autocrlf", "true");
    put(src, "crlf.txt", "one\r\ntwo\r\n");
    put(src, "a.txt", "one\r\nedited\r\n");
    run(src, "add", "crlf.txt");
    const { folder } = await carry({ from: src, dataDir });
    expect(state(folder)).toEqual(state(src));
    expect(run(folder, "show", ":crlf.txt")).toBe("one\ntwo\n");
  });

  it("arrives with nothing changed where Git writes every text with CRLF, as Git for Windows does", async () => {
    const settings = join(at.root, "settings"), plain = process.env.GIT_CONFIG_GLOBAL;
    writeFileSync(settings, "[core]\n\tautocrlf = true\n");
    put(src, "a.txt", "one\nstaged\n");
    run(src, "add", "a.txt");
    put(src, "new.txt", "new\n");
    const was = state(src);
    process.env.GIT_CONFIG_GLOBAL = settings;
    let folder: string, there: ReturnType<typeof state>;
    try { ({ folder } = await carry({ from: src, dataDir })); there = state(folder); } finally { process.env.GIT_CONFIG_GLOBAL = plain; }
    expect(there).toEqual(was);
    expect([readFileSync(join(folder, "a.txt"), "utf8"), readFileSync(join(folder, "picture.bin"))]).toEqual(["one\r\nstaged\r\n", readFileSync(join(src, "picture.bin"))]);
  });
});

describe("what stays behind", () => {
  it("leaves ignored files and environment files where they are, staged or new", async () => {
    put(src, ".gitignore", "build/\n");
    put(src, "build/out", "x");
    put(src, ".env", "KEY=1");
    put(src, "config/.env.local", "KEY=1");
    put(src, "prod.env", "KEY=1");
    put(src, ".envrc", "KEY=1");
    put(src, ".env.example", "KEY=");
    run(src, "add", ".env", ".gitignore");
    const before = digest(src), { folder, manifest } = await carry({ from: src, dataDir });
    expect(digest(src)).toBe(before);
    expect(readdirSync(folder).sort()).toEqual([".env.example", ".git", ".gitignore", "a.txt", "gone.txt", "old", "picture.bin"]);
    expect(readdirSync(join(folder, "old"))).toEqual(["name.txt"]);
    expect(existsSync(join(folder, "config"))).toBe(false);
    const objects = run(folder, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").trim().split("\n");
    for (const id of objects) expect(run(folder, "cat-file", "-p", id)).not.toContain("KEY=1");
    expect(manifest.files).toBe(6);
  });

  it("runs none of the repository's hooks, filters, watchers or commands on either side", async () => {
    const sh = program();
    put(src, "watched.txt", "x\n");
    commit(src);
    for (const hook of ["pre-commit", "post-checkout", "post-index-change", "reference-transaction", "post-merge", "fsmonitor-watchman"]) { put(src, `.git/hooks/${hook}`, readFileSync(sh)); chmodSync(join(src, ".git", "hooks", hook), 0o755); }
    for (const [key, value] of [["core.fsmonitor", sh], ["core.sshCommand", sh], ["core.pager", sh], ["core.editor", sh], ["core.gitProxy", sh], ["credential.helper", `!${sh}`], ["filter.x.clean", sh], ["filter.x.smudge", sh], ["filter.x.process", sh], ["diff.external", sh], ["gpg.program", sh], ["core.alternateRefsCommand", sh]]) run(src, "config", key!, value!);
    put(src, "watched.txt", "changed\n");
    const { folder } = await carry({ from: src, dataDir });
    expect(existsSync(marker())).toBe(false);
    expect(readdirSync(join(folder, ".git"))).not.toContain("hooks");
    expect(readFileSync(join(folder, "watched.txt"), "utf8")).toBe("changed\n");
  });

  it("says why, with nothing changed on either side", async () => {
    const cases: Array<[string, (folder: string) => Partial<Parameters<typeof carry>[0]> | void]> = [
      ["none", (folder) => { rmSync(join(folder, ".git"), { recursive: true, force: true }); }],
      ["home", (folder) => ({ home: folder })],
      ["home", (folder) => ({ home: join(folder, "old") })],
      ["shared", (folder) => ({ others: [{ name: "Other", folder: join(folder, "old") }] })],
      ["layout", (folder) => { put(folder, ".git/objects/info/alternates", `${at.root}\n`); }],
      ["layout", (folder) => { run(folder, "config", "core.worktree", at.root); }],
      ["submodules", (folder) => { repository(join(folder, "nested")); }],
      ["submodules", (folder) => { run(folder, "update-index", "--add", "--cacheinfo", `160000,${run(folder, "rev-parse", "HEAD").trim()},sub`); }],
      ["filters", (folder) => { put(folder, ".gitattributes", "*.bin filter=lfs\n"); }],
      ["busy", (folder) => { put(folder, ".git/MERGE_HEAD", run(folder, "rev-parse", "HEAD")); }],
      ["env", (folder) => { put(folder, ".env.production", "x"); commit(folder); }],
      ["tooMany", () => ({ limits: { ...CODE_LIMITS, files: 2 } })],
      ["tooMuch", (folder) => { put(folder, "large", "x".repeat(2_000)); return { limits: { ...CODE_LIMITS, changed: 1_000 } }; }],
    ];
    let n = 0;
    for (const [why, change] of cases) {
      const folder = repository(join(at.root, `case-${n++}`)), more = change(folder) ?? {}, before = digest(folder);
      expect(await stays({ from: folder, dataDir, ...more }), `${n} ${why}`).toBe(why);
      expect(digest(folder), `${n} ${why}`).toBe(before);
    }
    expect(existsSync(join(dataDir, "workspaces", BOT))).toBe(false);
    rmSync(join(src, ".git"), { recursive: true, force: true });
    run(src, "init", "-q");
    expect(await stays({ from: src, dataDir })).toBe("none");
  });

  it("has names every place can hold, and tells names apart where case does not", async () => {
    const tree = (...paths: string[]) => { const blob = run(src, "hash-object", "-w", "a.txt").trim(); for (const path of paths) run(src, "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`); };
    for (const path of ["con.txt", "a:b", "back\\slash", "dot.", "what?", "deep/aux/x", "GIT~1/x"]) {
      try { tree(path); } catch { continue; }
      expect(await stays({ from: src, dataDir }), path).toBe("names");
      run(src, "rm", "-q", "--cached", "--", path);
    }
    tree("Folder/x", "folder/y");
    const there = { ...await thereFacts(dataDir, BOT, undefined), ignoresCase: true };
    await expect(readProject({ folder: src, scratch: join(at.root, "read"), there, home: dataDir })).rejects.toMatchObject({ why: "names" });
    await expect(readProject({ folder: src, scratch: join(at.root, "read2"), there: { ...there, ignoresCase: false, pathRoom: 8 }, home: dataDir })).rejects.toMatchObject({ why: "names" });
    await expect(readProject({ folder: src, scratch: join(at.root, "read3"), there: { ...there, git: "missing" }, home: dataDir })).rejects.toMatchObject({ why: "gitThere" });
    await expect(readProject({ folder: src, scratch: join(at.root, "read4"), there: { ...there, tip: "a".repeat(40), branch: "main", ignoresCase: false }, home: dataDir })).rejects.toMatchObject({ why: "ahead" });
  });

  it.skipIf(WINDOWS)("refuses links that leave the project, and Git data that is really elsewhere", async () => {
    for (const target of ["/etc/passwd", "../outside", "old/../../outside", ".git/hooks"]) {
      symlinkSync(target, join(src, "link"));
      expect(await stays({ from: src, dataDir }), target).toBe("links");
      rmSync(join(src, "link"));
    }
    const other = repository(join(at.root, "other")), trick = at.folder("trick");
    writeFileSync(join(trick, ".git"), `gitdir: ${join(other, ".git")}\n`);
    expect(await stays({ from: trick, dataDir })).toBe("layout");
    rmSync(join(trick, ".git"));
    symlinkSync(join(other, ".git"), join(trick, ".git"));
    expect(await stays({ from: trick, dataDir })).toBe("layout");
    mkdirSync(join(dataDir, "workspaces", BOT), { recursive: true });
    symlinkSync(at.folder("elsewhere"), join(dataDir, "workspaces", BOT, "moved-projects"));
    await expect(carry({ from: src, dataDir })).rejects.toThrow(/link/u);
    expect(readdirSync(join(at.root, "elsewhere"))).toEqual([]);
  });

  it("takes along what Git was told not to look at", async () => {
    run(src, "update-index", "--assume-unchanged", "a.txt");
    run(src, "update-index", "--skip-worktree", "gone.txt");
    put(src, "a.txt", "hidden edit\n");
    put(src, "gone.txt", "hidden too\n");
    const { folder } = await carry({ from: src, dataDir });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("hidden edit\n");
    expect(readFileSync(join(folder, "gone.txt"), "utf8")).toBe("hidden too\n");
  });
});

describe("a move that stops half-way", () => {
  it("is never taken for a checkout, and goes on from a rename that was not written down", async () => {
    const { folder } = await carry({ from: src, dataDir, id: "one" });
    expect((await staged(dataDir, BOT, "one"))?.placed).toEqual({ how: "own", folder });
    // Stopped after the rename and before it was written down.
    const file = join(arrivingDir(dataDir, BOT, "one"), "arrival.json"), record = JSON.parse(readFileSync(file, "utf8"));
    delete record.placed;
    writeFileSync(file, JSON.stringify(record));
    expect(await place(dataDir, BOT, "one", null)).toEqual({ how: "own", folder });
    expect(readdirSync(dirname(folder)).sort()).toEqual([".arriving", "project"]);
    // Stopped while it was unpacked: no record, so nothing is there to place.
    rmSync(file);
    expect(await place(dataDir, BOT, "one", null)).toBeNull();
  });
});

describe("a move tried again", () => {
  it("brings what it placed before up to date rather than leaving a second checkout", async () => {
    const first = await carry({ from: src, dataDir, id: "one" });
    put(src, "a.txt", "worked on meanwhile\n");
    commit(src, "meanwhile");
    const second = await carry({ from: src, dataDir, id: "one" });
    expect(second).toMatchObject({ how: "own", folder: first.folder });
    expect(state(second.folder)).toEqual(state(src));
    expect(readdirSync(dirname(first.folder)).sort()).toEqual([".arriving", "project"]);
  });
});

describe("coming back to a folder the bot worked in here", () => {
  const away = async (change: (folder: string) => void) => {
    const cloud = at.folder("cloud"), { folder } = await carry({ from: src, dataDir: cloud });
    change(folder);
    return folder;
  };

  it("brings it forward with commits and edits when it is as the bot left it, and leaves what Git ignores", async () => {
    put(src, ".gitignore", "node_modules/\n");
    commit(src);
    put(src, "node_modules/x", "kept");
    put(src, ".env", "KEEP=1");
    const from = await away((folder) => {
      put(folder, "a.txt", "from away\n");
      run(folder, "rm", "-q", "gone.txt");
      commit(folder, "away");
      put(folder, "a.txt", "from away\nstaged\n");
      run(folder, "add", "a.txt");
      put(folder, "a.txt", "from away\nstaged\nedited\n");
      put(folder, "new.txt", "new\n");
    });
    // A hook of the person's own is not run by it.
    if (!WINDOWS) for (const hook of ["post-index-change", "reference-transaction", "post-checkout"]) { put(src, `.git/hooks/${hook}`, readFileSync(program())); chmodSync(join(src, ".git", "hooks", hook), 0o755); }
    const back = await carry({ from, dataDir, back: src });
    expect(back).toMatchObject({ how: "forward", folder: src });
    expect(existsSync(marker())).toBe(false);
    if (!WINDOWS) for (const hook of ["post-index-change", "reference-transaction", "post-checkout"]) rmSync(join(src, ".git", "hooks", hook));
    expect({ ...state(src), status: state(src).status.replace("?? .env\n", "") }).toEqual(state(from));
    expect(readFileSync(join(src, "node_modules", "x"), "utf8")).toBe("kept");
    expect(readFileSync(join(src, ".env"), "utf8")).toBe("KEEP=1");
    expect(run(src, "fsck")).not.toMatch(/missing|broken/u);
    expect(readdirSync(join(dataDir, "workspaces", BOT, "moved-projects"))).toEqual([".arriving"]);
  });

  it("changes nothing in it when nothing was done away", async () => {
    put(src, "a.txt", "an edit that went along\n");
    const from = await away(() => {}), before = digest(src);
    expect(await carry({ from, dataDir, back: src })).toMatchObject({ how: "same", folder: src });
    expect(digest(src)).toBe(before);
  });

  it.each<[string, () => void]>([
    ["is edited", () => put(src, "a.txt", "mine\n")],
    ["has a new file where one arrives", () => put(src, "new.txt", "mine\n")],
    ["has an ignored file where one arrives", () => { put(src, ".git/info/exclude", "new.txt\n"); put(src, "new.txt", "mine\n"); }],
    ["is on another branch", () => run(src, "checkout", "-q", "-b", "mine")],
    ["has commits of its own", () => { put(src, "a.txt", "mine\n"); commit(src); }],
    ["is gone", () => rmSync(src, { recursive: true, force: true })],
  ])("leaves it alone, and gives the bot a checkout of its own, when it %s", async (_name, change) => {
    const from = await away((folder) => { put(folder, "new.txt", "from away\n"); commit(folder, "away"); });
    change();
    const kept = () => (existsSync(src) ? { ...state(src), file: readFileSync(join(src, "a.txt"), "utf8"), fresh: existsSync(join(src, "new.txt")) && readFileSync(join(src, "new.txt"), "utf8") } : null);
    const before = kept(), back = await carry({ from, dataDir, back: src });
    expect(back.how).toBe("own");
    expect(state(back.folder)).toEqual(state(from));
    expect(kept()).toEqual(before);
  });
});
