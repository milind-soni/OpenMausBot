import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "./git.ts";
import { arrivingDir, place, staged, thereFacts } from "./place.ts";
import { CODE_LIMITS, readProject, secretInHistory } from "./project.ts";
import { envPath } from "./rules.ts";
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

describe("an edit Git can only see by reading the file", () => {
  /** Writes `body` over a file of the same length so that its size and times are the ones in the index, as for an edit in
   * the second of the last `git add`. The index is as old as the file, which is how Git knows to read it. */
  const unseen = (folder: string, path: string, body: string, time: number, hidden = false) => {
    const file = join(folder, path), was = readFileSync(file);
    expect(Buffer.byteLength(body)).toBe(was.length);
    for (;;) {
      writeFileSync(file, was);
      utimesSync(file, time, time);
      run(folder, "update-index", "--really-refresh");
      if (hidden) run(folder, "update-index", "--assume-unchanged", path);
      const noted = Math.floor(lstatSync(file).ctimeMs / 1_000);
      writeFileSync(file, body);
      utimesSync(file, time, time);
      utimesSync(join(folder, ".git", "index"), time, time);
      if (Math.floor(lstatSync(file).ctimeMs / 1_000) === noted) return;
    }
  };

  it.each<[string, number, boolean]>([["on a whole second", 1_750_000_000, false], ["within a second", 1_750_000_000.7, false], ["in a file Git was told not to look at", 1_750_000_000, true]])("goes along when it was made %s", async (_name, time, hidden) => {
    unseen(src, "a.txt", "two\n", time, hidden);
    const { folder } = await carry({ from: src, dataDir });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("two\n");
  });

  it("comes back too, and one in the folder here is never written over", async () => {
    const away = await carry({ from: src, dataDir: at.folder("cloud") });
    unseen(away.folder, "a.txt", "two\n", 1_750_000_000);
    const back = await carry({ from: away.folder, dataDir, back: src });
    expect([back.how, readFileSync(join(src, "a.txt"), "utf8")]).toEqual(["forward", "two\n"]);
    const mine = repository(join(at.root, "mine")), out = await carry({ from: mine, dataDir: at.folder("cloud-2") });
    put(out.folder, "a.txt", "from away\n");
    commit(out.folder, "away");
    unseen(mine, "a.txt", "me!\n", 1_750_000_000);
    expect(await carry({ from: out.folder, dataDir, back: mine })).toMatchObject({ how: "own", left: mine });
    expect(readFileSync(join(mine, "a.txt"), "utf8")).toBe("me!\n");
  });
});

describe("files Git would write another way than they are", () => {
  it.each([
    ["run.bat", "*.bat text eol=crlf\n", "one\r\ntwo\r\n"], ["a.sh", "* text=auto\n*.sh text eol=lf\n", "one\r\ntwo\r\n"], ["b.txt", "*.txt text\n", "one\r\ntwo\r\n"],
    ["mixed.bat", "*.bat text eol=crlf\n", "one\r\ntwo\nthree\r\n"], ["id.txt", "*.txt ident\n", "$Id: 0123 $\n"],
  ].flatMap(([name, attributes, body]) => [[name!, "unchanged", attributes!, body!], [name!, "changed", attributes!, body!]] as Array<[string, string, string, string]>))("arrive to the byte, and are no change on the way back: %s, which Git here takes for %s", async (name, git, attributes, body) => {
    put(src, name, body);
    commit(src, "as it was written");
    if (git === "unchanged") { utimesSync(join(src, name), 1_750_000_000, 1_750_000_000); run(src, "update-index", "--really-refresh"); }
    put(src, ".gitattributes", attributes);
    run(src, "add", ".gitattributes");
    run(src, "commit", "-qm", "attributes");
    const { index, head } = state(src);
    if (git === "unchanged") expect(state(src).status).toBe("");
    const out = await carry({ from: src, dataDir: at.folder("cloud") });
    expect(readFileSync(join(out.folder, name), "utf8")).toBe(body);
    expect(state(out.folder)).toMatchObject({ head, index });
    expect(run(out.folder, "rev-parse", out.manifest.work)).toBe(run(out.folder, "rev-parse", "HEAD^{tree}"));
    put(out.folder, "new.txt", "from away\n");
    run(out.folder, "add", "new.txt");
    run(out.folder, "commit", "-qm", "away");
    expect(await carry({ from: out.folder, dataDir, back: src })).toMatchObject({ how: "forward", folder: src });
    expect(readFileSync(join(src, name), "utf8")).toBe(body);
  });
});

describe("what stays behind", () => {
  it("knows an environment file by its name, whatever was added to it", () => {
    const held = [".env", ".ENV", ".env.local", ".env.production", ".env copy", ".env copy 2", "Copy of .env", ".env~", ".env1", ".env2", ".env (1)", ".env,bak", ".env-old", ".env_file", "#.env#", ".envrc", ".envrc.local", ".envs/.production/.postgres",
      "prod.env", "prod.env.bak", "local.env~", "backup.env.old", "app.env.yaml", "app.env.json", "test.env.sh", ".env.js", ".env.py", ".env.sql", ".env-utils.ts", ".flaskenv", ".flaskenv.bak", ".dev.vars", ".dev.vars.production", ".env.example.local", "a/.env/b.txt"];
    // A template is made to be shared, and says nothing but the names.
    const free = [".env.example", ".env.local.example", ".env.production.sample", ".env-template", ".env.dist", "example.env", ".dev.vars.example", ".envrc.example", "environment.ts", "env.d.ts", "vite-env.d.ts", "vite.env.d.ts",
      "app.env.ts", "config/prod.env.js", "jest.env.test.mjs", ".environment", ".envoy.yaml", "env", "env/index.ts", "src/environment/a.ts", "envelope.txt", "a.envelope", "dev.vars.ts", "README.md",
      "App.Env.ex", "x.env.exs", "Lib.Env.hs", "x.env.c", "x.env.cpp", "x.env.h", "x.env.lua", "x.env.sql", "x.env.dart", "x.env.nix", "foo.env-utils.ts", "x.env_vars.py", "foo.envs.go"];
    expect(held.filter((path) => !envPath(path))).toEqual([]);
    expect(free.filter((path) => envPath(path))).toEqual([]);
  });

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
  });

  it("stays when its last checkout there has commits it lacks, and only when that was a checkout of the same project", async () => {
    const cwd = (await carry({ from: src, dataDir })).folder;
    expect(await stays({ from: src, dataDir, cwd }), "nothing was done there").toBe("went");
    put(cwd, "a.txt", "done there\n");
    commit(cwd, "there");
    expect((await thereFacts(dataDir, BOT, cwd)).roots).toEqual([run(src, "rev-list", "--max-parents=0", "HEAD").trim()]);
    expect(await stays({ from: src, dataDir, cwd })).toBe("ahead");
    const other = at.folder("other");
    run(other, "init", "-q", "-b", "main"); put(other, "b.txt", "another beginning\n"); commit(other);
    expect(await stays({ from: other, dataDir, cwd }), "another project on a branch of the same name").toBe("went");
    // Cut short at both ends, both begin with the same commit all the same.
    commit((put(src, "a.txt", "two\n"), src), "second");
    const cut = join(at.root, "cut");
    run(at.root, "clone", "-q", "--depth", "1", `file://${src.replaceAll("\\", "/")}`, cut);
    const again = (await carry({ from: cut, dataDir })).folder;
    put(again, "a.txt", "done there\n"); commit(again, "there");
    expect(await stays({ from: cut, dataDir, cwd: again })).toBe("ahead");
  });

  it("looks for an environment file in the older commits, and says when there are too many to tell", async () => {
    const read = async (name: string) => readProject({ folder: src, scratch: join(at.root, name), there: await thereFacts(dataDir, BOT, undefined), home: dataDir });
    expect(await secretInHistory(await read("none"))).toBeNull();
    put(src, "config/.env.example", "KEY="); put(src, "app.env.ts", "x"); commit(src, "no secret");
    expect(await secretInHistory(await read("template"))).toBeNull();
    put(src, "config/.env.local", "KEY=1"); commit(src, "by mistake");
    rmSync(join(src, "config", ".env.local")); commit(src, "taken out");
    expect(await secretInHistory(await read("one"))).toBe("config/.env.local");
    put(src, ".env", "KEY=2"); commit(src, "another"); rmSync(join(src, ".env")); commit(src, "taken out too");
    expect(await secretInHistory(await read("two")), "every one, so that one added later is seen to be new").toBe(".env, config/.env.local");
    const names = Array.from({ length: 12 }, (_, n) => `packages/service-${String(n).padStart(2, "0")}/.env`);
    for (const name of names) put(src, name, "KEY=3");
    commit(src, "many"); for (const name of names) rmSync(join(src, name)); commit(src, "all out");
    const many = await secretInHistory(await read("many"));
    expect(many).toMatch(/^\.env, config\/\.env\.local, packages\/service-00\/\.env, .* \+\d$/u);
    expect(many!.length).toBeLessThan(170);
    put(src, `packages/service-99/.env`, "KEY=4"); commit(src, "one more"); rmSync(join(src, "packages/service-99/.env")); commit(src, "out");
    expect(await secretInHistory(await read("more"))).not.toBe(many);
    expect(await secretInHistory(await read("late"), 0)).toBeUndefined();
  });

  it.skipIf(WINDOWS)("gives up on a stopped command whose output something it started still holds", async () => {
    const bin = at.folder("bin"), held = join(at.root, "held"), { PATH } = process.env;
    // In a group of its own, as the one that is stopped does not reach it.
    writeFileSync(join(bin, "git"), `#!${process.execPath}\nconst child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });\nrequire("node:fs").writeFileSync(${JSON.stringify(held)}, String(child.pid));\nsetInterval(() => {}, 1000);\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const began = Date.now();
      await expect(git({ cwd: src, until: began + 10_000 }, ["log"])).rejects.toThrow("git log did not answer in time");
      expect(Date.now() - began).toBeLessThan(40_000);
      const pid = Number(readFileSync(held, "utf8"));
      expect(() => process.kill(pid, 0), "it still held it").not.toThrow();
    } finally {
      process.env.PATH = PATH;
      if (existsSync(held)) process.kill(Number(readFileSync(held, "utf8")), "SIGKILL");
    }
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

  it("keeps what is staged here and never travels", async () => {
    put(src, ".env", "KEEP=1");
    run(src, "add", ".env");
    const from = await away((folder) => { put(folder, "a.txt", "from away\n"); commit(folder); put(folder, "new.txt", "new\n"); });
    expect(await carry({ from, dataDir, back: src })).toMatchObject({ how: "forward" });
    expect(run(src, "status", "--porcelain")).toBe("A  .env\n?? new.txt\n");
  });

  /** A folder here with one change of each kind on its way, and what it holds to the byte. */
  const every = async () => {
    put(src, "locked/x.txt", "x\n");
    put(src, "was-file", "file\n");
    commit(src, "more");
    const from = await away((folder) => {
      put(folder, "a.txt", "from away\n");
      put(folder, "locked/x.txt", "from away\n");
      rmSync(join(folder, "gone.txt"));
      rmSync(join(folder, "was-file"));
      put(folder, "was-file/deep/x.txt", "now a folder\n");
      put(folder, "zz/new.txt", "new\n");
      commit(folder, "away");
    });
    return { from, was: { ...state(src), files: files(src) } };
  };
  const files = (folder: string) => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).filter((path) => !path.includes(`${sep}.git${sep}`)).sort().map((path) => [path, readFileSync(path, "utf8")]));

  it("puts it back as it was when it can't be brought forward to the end", async () => {
    const { from, was } = await every();
    put(src, ".git/refs/heads/main.lock", "");
    const back = await carry({ from, dataDir, back: src, id: "locked" });
    expect(back).toMatchObject({ how: "own", left: src });
    expect([back.partly, (await staged(dataDir, BOT, "locked"))?.bringing]).toEqual([undefined, was.head]);
    rmSync(join(src, ".git", "refs", "heads", "main.lock"));
    expect({ ...state(src), files: files(src) }).toEqual(was);
    expect(state(back.folder)).toEqual(state(from));
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)("puts it back when only some of its files could be written", async () => {
    const { from, was } = await every();
    chmodSync(join(src, "locked"), 0o555);
    const back = await carry({ from, dataDir, back: src, id: "locked" });
    chmodSync(join(src, "locked"), 0o755);
    expect([back.how, back.left, back.partly, (await staged(dataDir, BOT, "locked"))?.bringing]).toEqual(["own", src, undefined, was.head]);
    expect({ ...state(src), files: files(src) }).toEqual(was);
  });

  /** The app stopped after this many of the Git commands that change the folder here, and placing is asked again. */
  const stopped = async (from: string, after: "files" | "branch" | "some files", meanwhile = () => {}) => {
    const id = "stopped", made = await carry({ from, dataDir: at.folder("read"), id: "read" }), { manifest } = made;
    await carry({ from, dataDir, id });
    const folder = arrivingDir(dataDir, BOT, id), file = join(folder, "arrival.json"), record = JSON.parse(readFileSync(file, "utf8")), was = state(src).head;
    // The checkout back where it arrives, not placed yet, and the folder here as each step leaves it.
    renameSync(record.placed.folder, join(folder, "work"));
    delete record.placed; delete record.as;
    writeFileSync(file, JSON.stringify({ ...record, bringing: was }));
    run(src, "fetch", "-q", join(folder, "work"), manifest.tip);
    rmSync(join(src, ".git", "FETCH_HEAD"), { force: true });
    if (after === "some files") { put(src, "a.txt", "from away\n"); rmSync(join(src, "was-file")); put(src, "was-file/deep/x.txt", "now a folder\n"); rmSync(join(src, "gone.txt")); }
    else run(src, "read-tree", "-m", "-u", was, manifest.tip);
    if (after === "branch") run(src, "update-ref", "refs/heads/main", manifest.tip);
    meanwhile();
    return place(dataDir, BOT, id, src);
  };

  it.each(["some files", "files", "branch"] as const)("is brought forward all the same when the app stopped after %s", async (after) => {
    const { from } = await every();
    expect(await stopped(from, after)).toEqual({ how: "forward", folder: src });
    expect(state(src)).toEqual(state(from));
    expect(Object.values(files(src))).toEqual(Object.values(files(from)));
  });

  it("says so when the app stopped half-way and it can't be put back, and leaves what the person did since", async () => {
    const { from } = await every();
    const back = await stopped(from, "some files", () => put(src, "a.txt", "mine since\n"));
    expect(back).toMatchObject({ how: "own", left: src, partly: true });
    expect(readFileSync(join(src, "a.txt"), "utf8")).toBe("mine since\n");
    expect(readFileSync(join(src, "gone.txt"), "utf8")).toBe("gone\n");
    expect(state(back!.folder)).toEqual(state(from));
  });

  const lock = () => join(src, ".git", "index.lock");
  it("goes on past the lock an app stopped half-way left on its index, once the Git it had started is over", async () => {
    const { from } = await every();
    // One that is still running for a moment, as a stopped app's Git can be.
    const child = spawn(process.execPath, ["-e", "process.stdin.on('data', () => process.exit())"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    let over = false;
    const ended = new Promise<void>((resolve) => { child.once("exit", () => { over = true; resolve(); }); });
    const placing = stopped(from, "some files", () => {
      writeFileSync(lock(), "openmausbot move stopped\n");
      put(join(arrivingDir(dataDir, BOT, "stopped"), "compare"), "pid", String(child.pid));
      child.stdin!.end("go");
    });
    expect(await placing).toEqual({ how: "forward", folder: src });
    expect(over).toBe(true);
    await ended;
    expect(existsSync(lock())).toBe(false);
    expect(readdirSync(join(src, ".git")).filter((name) => name.startsWith("index"))).toEqual(["index"]);
    expect(state(src)).toEqual(state(from));
  });

  it.each([["someone's own", ""], ["another move's", "openmausbot move another\n"]])("leaves a lock on its index that is %s, and changes nothing", async (_name, body) => {
    const from = await away((folder) => { put(folder, "a.txt", "from away\n"); commit(folder, "away"); }), was = files(src);
    writeFileSync(lock(), body);
    expect(await carry({ from, dataDir, back: src })).toMatchObject({ how: "own", left: src });
    expect(readFileSync(lock(), "utf8")).toBe(body);
    expect(files(src)).toEqual(was);
  });

  it("leaves it alone when another bot works in it by now", async () => {
    const from = await away((folder) => { put(folder, "a.txt", "from away\n"); commit(folder, "away"); }), before = digest(src);
    expect(await carry({ from, dataDir, back: src, othersThere: [{ name: "Other", folder: join(src, "old") }] })).toMatchObject({ how: "own", left: src });
    expect(digest(src)).toBe(before);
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
