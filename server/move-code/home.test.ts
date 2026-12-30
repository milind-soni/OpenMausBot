// What a whole homecoming does with the checkouts it finds here (home.ts): both kept when this computer's holds work My
// Cloud never had, and nothing brought back when My Cloud has it all.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { keepCheckouts } from "./home.ts";
import { commit, digest, put, repository, run, state, temporary } from "./testing.ts";

const R1 = "a0000000-0000-4000-8000-000000000001";
let at: ReturnType<typeof temporary>;
afterEach(() => at.remove());

/** A computer whose bots came home by the restore `R1`: `here` stood in its place before, and `cloud` came. */
function home() {
  at = temporary();
  const dataDir = at.folder("data"), safety = join(dataDir, ".backups", `safety-${R1}`);
  const projects = (base: string, bot: string) => join(base, "workspaces", bot, "moved-projects");
  mkdirSync(join(safety, "data"), { recursive: true });
  writeFileSync(join(dataDir, ".backups", "last-restore.json"), JSON.stringify({ restored: true, id: R1, safetyCopyPath: safety }), { mode: 0o600 });
  return { dataDir, here: (bot: string, name: string) => join(projects(join(safety, "data"), bot), name), cloud: (bot: string, name: string) => join(projects(dataDir, bot), name),
    names: (bot: string) => readdirSync(projects(dataDir, bot)).sort(), keep: (bots: string[], id = R1) => keepCheckouts(dataDir, id, bots, () => {}) };
}
/** The same project on both sides. */
function both(w: ReturnType<typeof home>, bot: string, name = "app") {
  const here = repository(w.here(bot, name)), cloud = w.cloud(bot, name);
  mkdirSync(join(cloud, ".."), { recursive: true });
  cpSync(here, cloud, { recursive: true });
  return { here, cloud };
}

describe("a checkout here that My Cloud's data took the place of", () => {
  it.each([
    ["a commit", (folder: string) => { put(folder, "a.txt", "made here\n"); commit(folder); }],
    ["an edit", (folder: string) => put(folder, "a.txt", "edited here\n")],
    ["a new file", (folder: string) => put(folder, "new.txt", "new here\n")],
    ["a removed file", (folder: string) => { run(folder, "rm", "-q", "--cached", "a.txt"); }],
    ["a commit on another branch", (folder: string) => { run(folder, "checkout", "-q", "-b", "idea"); put(folder, "a.txt", "an idea\n"); commit(folder); run(folder, "checkout", "-q", "main"); }],
    ["a commit only a tag names", (folder: string) => { run(folder, "checkout", "-q", "--detach"); put(folder, "a.txt", "tagged\n"); commit(folder); run(folder, "tag", "tried"); run(folder, "checkout", "-q", "main"); }],
    ["a commit only a tag with a message names", (folder: string) => { run(folder, "checkout", "-q", "--detach"); put(folder, "a.txt", "tagged\n"); commit(folder); run(folder, "tag", "-a", "tried", "-m", "Tried"); run(folder, "checkout", "-q", "main"); }],
    ["a commit only a linked worktree is at", (folder: string) => { const linked = join(at.root, "linked"); run(folder, "worktree", "add", "-q", "--detach", linked); put(linked, "a.txt", "beside\n"); commit(linked); }],
    ["a stash", (folder: string) => { put(folder, "a.txt", "put away\n"); run(folder, "-c", "user.name=A", "-c", "user.email=a@example.com", "stash", "-q"); }],
  ])("with %s My Cloud never had comes back beside it, as it was, and My Cloud's isn't touched", async (_what, change) => {
    const w = home(), { here, cloud } = both(w, "b1");
    change(here);
    put(cloud, "a.txt", "gone on with there\n");
    commit(cloud);
    const was = digest(here), theirs = digest(cloud);
    const kept = [{ bot: "b1", left: w.cloud("b1", "app-2"), folder: cloud }];
    expect(await w.keep(["b1"])).toEqual(kept);
    expect([digest(w.cloud("b1", "app-2")), digest(cloud)]).toEqual([was, theirs]);
    expect(await w.keep(["b1"]), "asked again").toEqual(kept);
    expect(w.names("b1")).toEqual(["app", "app-2"]);
  });

  it("stays in the safety copy when My Cloud has all of it, also when My Cloud went on since", async () => {
    const w = home(), { here, cloud } = both(w, "b1");
    put(here, "a.txt", "an edit that went along\n");
    put(cloud, "a.txt", "an edit that went along\n");
    commit(cloud);
    put(cloud, "a.txt", "and on\n");
    const was = digest(here);
    expect(await w.keep(["b1"])).toEqual([]);
    expect([w.names("b1"), digest(here)]).toEqual([["app"], was]);
  });

  it("stays there too when the tags here name what My Cloud has, or what a remote's branch has", async () => {
    const w = home(), { here } = both(w, "b1"), tree = run(here, "rev-parse", "HEAD^{tree}").trim();
    run(here, "tag", "v1");
    run(here, "tag", "-a", "v1-said", "-m", "One");
    const there = run(here, "commit-tree", tree, "-m", "on the remote").trim();
    run(here, "update-ref", "refs/remotes/origin/old", there);
    run(here, "tag", "v0", there);
    expect(await w.keep(["b1"])).toEqual([]);
    expect(w.names("b1")).toEqual(["app"]);
    run(here, "update-ref", "-d", "refs/remotes/origin/old");
    expect(await w.keep(["b1"]), "now only the tag has it").toHaveLength(1);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("comes back beside My Cloud's when a folder in it can't be read, and holds up no other", async () => {
    const w = home(), { here } = both(w, "b1"), { here: other } = both(w, "b2"), { here: third } = both(w, "b3");
    put(here, "locked/new.txt", "new here\n");
    put(third, "a.txt", "edited here\n");
    chmodSync(join(here, "locked"), 0);
    chmodSync(join(other, ".."), 0);
    try {
      expect((await w.keep(["b1", "b2", "b3"])).map(({ bot }) => bot)).toEqual(["b1", "b3"]);
    } finally { for (const path of [join(here, "locked"), join(w.cloud("b1", "app-2"), "locked"), join(other, "..")]) if (existsSync(path)) chmodSync(path, 0o700); }
  });

  it("takes no name that is another one's here", async () => {
    const w = home(), { here } = both(w, "b1"), second = repository(w.here("b1", "app-2"));
    put(here, "a.txt", "edited here\n");
    put(second, "a.txt", "the second one\n");
    const was = [digest(here), digest(second)];
    expect(await w.keep(["b1"])).toEqual([{ bot: "b1", left: w.cloud("b1", "app-3"), folder: w.cloud("b1", "app") }]);
    expect([digest(w.cloud("b1", "app-3")), digest(w.cloud("b1", "app-2"))]).toEqual(was);
    expect(w.names("b1")).toEqual(["app", "app-2", "app-3"]);
  });

  it("is back under its own name when My Cloud has none by that name, with nothing to say", async () => {
    const w = home(), here = repository(w.here("b1", "app")), was = state(here);
    expect(await w.keep(["b1"])).toEqual([]);
    expect(state(w.cloud("b1", "app"))).toEqual(was);
    expect(await w.keep(["b1"])).toEqual([]);
    expect(w.names("b1")).toEqual(["app"]);
  });

  it("comes back too when it can't be compared, and one whose rename was cut short goes on", async () => {
    const w = home(), { here } = both(w, "b1");
    put(here, ".git/MERGE_HEAD", `${run(here, "rev-parse", "HEAD")}`);
    expect(await w.keep(["b1"])).toHaveLength(1);
    renameSync(w.cloud("b1", "app-2"), here);
    expect(await w.keep(["b1"])).toEqual([{ bot: "b1", left: w.cloud("b1", "app-2"), folder: w.cloud("b1", "app") }]);
    expect(w.names("b1")).toEqual(["app", "app-2"]);
  });

  it("is left alone for a bot My Cloud no longer has, and after another restore than the one that brought them", async () => {
    const w = home(), { here } = both(w, "b1");
    put(here, "a.txt", "edited here\n");
    expect([await w.keep(["b2"]), await w.keep(["b1"], "a0000000-0000-4000-8000-000000000002")]).toEqual([[], []]);
    expect(w.names("b1")).toEqual(["app"]);
  });
});
