import { randomFillSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { provideGithubSignIn } from "./github/token.ts";
import { fetchSkillFromSource } from "./skill-fetch.ts";
import { filesInPack, gitBlobSha } from "./skill-pack.ts";
import { fakeGitHub, type FakeGitHubOptions, type FakeRepoEntry, packed, type PackEntry } from "./testing/fake-github.ts";

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\n# ${name}\n`;
const LFS = "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 9000\n";
type Repo = Record<string, FakeRepoEntry>;

beforeEach(() => provideGithubSignIn(null));
afterEach(() => {
  vi.useRealTimers();
  provideGithubSignIn(null);
});

const collection = (skills: number, files: number): Repo => Object.fromEntries(Array.from({ length: skills }, (_, i) => [
  [`skills/skill-${i}/SKILL.md`, SKILL(`skill-${i}`)] as const,
  ...Array.from({ length: files - 1 }, (_none, j) => [`skills/skill-${i}/ref-${j}.md`, `# ${i} ${j}\n`] as const),
]).flat());

async function imported(source: string, repo: Repo, options: FakeGitHubOptions = {}, token: string | null = null) {
  const github = fakeGitHub({ "a/b": repo }, options);
  const sent: Array<{ url: string; signedIn: boolean; redirect?: string }> = [];
  const result = await fetchSkillFromSource(source, (async (input, init) => {
    sent.push({ url: String(input), signedIn: new Headers(init?.headers).has("authorization"), redirect: init?.redirect });
    return github.fetch(input, init);
  }) as typeof fetch, undefined, async () => ({ token }));
  const to = (host: string) => sent.filter(({ url }) => new URL(url).hostname === host);
  return { result, commit: github.commitOf("a/b"), api: to("api.github.com"), raw: to("raw.githubusercontent.com"), pack: to("codeload.github.com") };
}

/** Every folder asked for on its own and every file downloaded singly. */
const longWay = (source: string, repo: Repo) => imported(source, repo, { truncated: true });
const contentOf = (result: unknown, path: string) => (result as { skills: Array<{ files: Array<{ path: string; content: Buffer }> }> }).skills
  .flatMap((skill) => skill.files).find((file) => file.path === path)?.content.toString("utf8");

describe("a collection of skills in one listing and one download", () => {
  it("asks GitHub four times however many skills there are", async () => {
    const { result, commit, api, raw, pack } = await imported("a/b", collection(30, 4), { pack: true });
    expect(result).toMatchObject({ skills: expect.objectContaining({ length: 30 }) });
    expect(api.map(({ url }) => url.replace(commit, "COMMIT"))).toEqual([
      "https://api.github.com/repos/a/b/commits/HEAD",
      "https://api.github.com/repos/a/b/contents/?ref=COMMIT",
      "https://api.github.com/repos/a/b/git/trees/COMMIT?recursive=1",
    ]);
    expect(pack).toHaveLength(1);
    expect(raw).toEqual([]);
  });

  const MIXED: Repo = {
    ...collection(12, 4),
    "skills/pdf/SKILL.md": SKILL("pdf"), "skills/pdf/scripts/fill.py": { content: "print('fill')\n", executable: true },
    "skills/pdf/.cache/x": "x", "skills/pdf/deep/er/table.md": "| a |\n", "skills/pdf/link.md": { link: "../../secret" }, "skills/pdf/module": { submodule: true },
    "skills/pdf/model.bin": LFS, "skills/pdf/logo.png": Buffer.from([0x89, 0x50, 0, 0xff]), "skills/pdf/empty.txt": "",
    "skills/pdf-forms/SKILL.md": SKILL("Form Filler"), "skills/linked/SKILL.md": { link: "../pdf/SKILL.md" },
    ".claude/skills/helper/SKILL.md": SKILL("helper"), ".agents/skills/SKILL.md": SKILL("agents-one"), "packs/more/SKILL.md": SKILL("more"),
    "README.md": "# repo\n",
  };
  it.each<[string, string, Repo]>([
    ["every kind of entry", "a/b", MIXED],
    ["a folder of skills", "https://github.com/a/b/tree/main/skills", MIXED],
    ["a skill named by its folder", "a/b@pdf", MIXED],
    ["a skill named inside its SKILL.md", "a/b@form-filler", MIXED],
    ["a skill that isn't there", "a/b@nope", MIXED],
    ["more skills than one import takes", "a/b", collection(105, 1)],
    ["more files than one import takes", "a/b", collection(40, 30)],
    ["more folders than one import walks", "a/b", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`folder-${i}/one/SKILL.md`, SKILL(`one-${i}`)]))],
    ["a SKILL.md that is too long", "a/b", { ...collection(30, 1), "skills/long/SKILL.md": `${SKILL("long")}${"x".repeat(300 * 1024)}` }],
    ["no skills", "a/b", { "docs/one/README.md": "# One" }],
  ])("brings in the same as the long way: %s", async (_name, source, repo) => {
    const [short, long] = [await imported(source, repo, { pack: true }), await longWay(source, repo)];
    expect(short.result).toEqual(long.result);
    expect(long.pack).toEqual([]);
  });

  it("leaves a link to one skill as it is", async () => {
    const repo: Repo = { "skills/one/SKILL.md": SKILL("one"), ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`skills/one/ref-${i}.md`, "# Ref"])) };
    const { api, raw, pack } = await imported("https://github.com/a/b/tree/main/skills/one", repo, { pack: true });
    expect([api.length, raw.length, pack.length]).toEqual([4, 41, 0]);
  });

  it("goes the long way when the listing is cut off", async () => {
    const { result, api, pack } = await imported("a/b", collection(10, 3), { pack: true, truncated: true });
    expect(result).toMatchObject({ skills: expect.objectContaining({ length: 10 }) });
    expect(api.length).toBeGreaterThan(20);
    expect(pack).toEqual([]);
  });

  it("leaves the long way every request it is allowed", async () => {
    const full = (folder: string) => Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${folder}/${String(i).padStart(3, "0")}/x.md`, "x"]));
    const { result, api } = await imported("a/b", { ...full("a"), ...full("b"), ...full("c"), ...full("d"), "d/012/SKILL.md": SKILL("last") }, { truncated: true });
    expect(result).toMatchObject({ skills: [{ source: "github.com/a/b/d/012" }] });
    expect(api).toHaveLength(321);
  });

  it.each([
    ["the pack", "codeload.github.com"],
    ["a file the pack left out", "raw.githubusercontent.com"],
  ])("brings nothing in when it is cancelled as %s ends", async (_name, host) => {
    const cancel = new AbortController();
    const github = fakeGitHub({ "a/b": collection(12, 3) }, { pack: (entries) => new Response(packed(entries.filter(({ path }) => !path.endsWith("skill-1/ref-0.md")))) });
    const fetcher = (async (input, init) => {
      const response = await github.fetch(input, init);
      if (new URL(String(input)).hostname !== host) return response;
      const body = new Uint8Array(await response.arrayBuffer());
      return new Response(new ReadableStream({
        start: (controller) => controller.enqueue(body),
        pull: (controller) => { cancel.abort(new Error("cancelled")); controller.close(); },
      }, { highWaterMark: 0 }));
    }) as typeof fetch;
    expect(await fetchSkillFromSource("a/b", fetcher, cancel.signal, async () => ({ token: null }))).toEqual({ error: "cancelled" });
  });

  it.each([
    ["few files", collection(5, 2)],
    ["much else in the repository", { ...collection(10, 3), "media/film.mp4": Buffer.alloc(3 * 1_048_576) }],
  ])("downloads single files with %s", async (_name, repo) => {
    const { result, raw, pack } = await imported("a/b", repo, { pack: true });
    expect(result).toHaveProperty("skills");
    expect(raw.length).toBeGreaterThan(0);
    expect(pack).toEqual([]);
  });

  it("downloads singly only the files the pack left out or changed", async () => {
    const repo = { ...collection(12, 3), "skills/skill-1/ref-0.md": "$Format:%H$\n", "skills/skill-3/model.bin": LFS };
    const { result, raw } = await imported("a/b", repo, {
      pack: (entries) => new Response(packed(entries.filter(({ path }) => !path.endsWith("skill-2/ref-1.md"))
        .map((entry) => (entry.path.endsWith("skill-1/ref-0.md") ? { ...entry, content: Buffer.from("0123456789\n\n") } : entry)))),
    });
    expect(raw.map(({ url }) => url.split("/").slice(-2).join("/")).sort()).toEqual(["skill-1/ref-0.md", "skill-2/ref-1.md"]);
    expect(result).toEqual((await longWay("a/b", repo)).result);
  });

  it.each([
    ["downloads singly only the LFS files a pack holds in full", 9_000, ["skill-3/model.bin"]],
    ["goes on with single files when full LFS files make the pack larger than its listing", 4 * 1_048_576, null],
  ])("%s", async (_name, fullBytes, singly) => {
    const repo = { ...collection(12, 3), "skills/skill-3/model.bin": LFS };
    const { result, raw } = await imported("a/b", repo, {
      pack: (entries) => new Response(packed(entries.map((entry) => (entry.path.endsWith("model.bin") ? { ...entry, content: Buffer.alloc(fullBytes, 7) } : entry)))),
    });
    if (singly) expect(raw.map(({ url }) => url.split("/").slice(-2).join("/"))).toEqual(singly);
    else expect(raw).toHaveLength(37);
    expect(result).toEqual((await longWay("a/b", repo)).result);
  });

  it("asks only for the named commit, refuses redirects, and never sends the sign-in there", async () => {
    const { commit, api, pack } = await imported("a/b", collection(12, 3), { pack: true }, "gho_syntheticSkillImportToken");
    expect(api.every(({ signedIn }) => signedIn)).toBe(true);
    expect(pack).toEqual([{ url: `https://codeload.github.com/a/b/tar.gz/${commit}`, signedIn: false, redirect: "error" }]);
  });

  it.each<[string, NonNullable<FakeGitHubOptions["pack"]>]>([
    ["is refused", () => new Response("no", { status: 404 })],
    ["redirects", () => { throw new TypeError("unexpected redirect"); }],
    ["is not a pack", () => new Response("<html>")],
    ["breaks off", (entries) => new Response(packed(entries).subarray(0, 700))],
    ["never ends", () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(4 * 1_048_576)); } }))],
  ])("goes on with single files when the pack %s", async (_name, pack) => {
    const repo = collection(12, 3);
    const { result, raw } = await imported("a/b", repo, { pack });
    expect(raw).toHaveLength(36);
    expect(result).toEqual((await longWay("a/b", repo)).result);
  });

  it("waits five seconds for a host that is blocked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let asked = () => {};
    const asking = new Promise<void>((resolve) => { asked = resolve; });
    const importing = imported("a/b", collection(12, 3), {
      pack: (_entries, init) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new Error("blocked")));
        asked();
      }),
    });
    await asking;
    await vi.advanceTimersByTimeAsync(4_900);
    let done = false;
    void importing.then(() => { done = true; });
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect((await importing).raw).toHaveLength(36);
  });

  it("fails for a private repository as it did, since files are only ever fetched without the sign-in", async () => {
    const github = fakeGitHub({ "a/b": collection(12, 3) }, { pack: () => new Response("no", { status: 404 }) });
    const fetcher = (async (input, init) => String(input).startsWith("https://raw.") ? new Response("no", { status: 404 }) : github.fetch(input, init)) as typeof fetch;
    expect(await fetchSkillFromSource("a/b", fetcher, undefined, async () => ({ token: "gho_syntheticSkillImportToken" }))).toEqual({ error: "download failed (404)" });
  });
});

describe("reading a pack nobody vouches for", () => {
  const file = (path: string, text: string): PackEntry => ({ path: `b-1/${path}`, type: "File", content: Buffer.from(text) });
  const wanted = (files: Record<string, string>) => new Map(Object.entries(files).map(([path, text]) => [path, { sha: gitBlobSha(Buffer.from(text)), size: Buffer.byteLength(text) }]));
  async function* inPieces(bytes: Uint8Array, size = 1_000, seen = { pieces: 0 }) {
    for (let at = 0; at < bytes.length; at += size) {
      seen.pieces += 1;
      yield bytes.subarray(at, at + size);
    }
  }
  const ROOMY = { bytes: 1_048_576, entries: 100 };

  it("takes the first plain file of a wanted name, size and hash, and nothing else", async () => {
    const files = await filesInPack(inPieces(packed([
      { path: "b-1/link.md", type: "SymbolicLink", linkpath: "/etc/passwd" },
      { path: "b-1/hard.md", type: "Link", linkpath: "b-1/good.md" },
      { path: "b-1/folder.md", type: "Directory" },
      file("../good.md", "good"), file("x/../good.md", "good"), file("other.md", "other"),
      file("changed.md", "evil"), file("changed.md", "real"),
      file("longer.md", "longer than it was"),
      file("good.md", "good"), file("good.md", "good"),
    ])), wanted({ "link.md": "link", "hard.md": "good", "folder.md": "", "good.md": "good", "changed.md": "real", "longer.md": "longer" }), ROOMY);
    expect([...files].map(([path, content]) => [path, content.toString()])).toEqual([["good.md", "good"]]);
  });

  // Noise now and then keeps it below tar's own limit of 1,000 to 1.
  const bomb = () => {
    const content = Buffer.alloc(256 * 1_048_576);
    for (let at = 0; at < content.length; at += 1_048_576) randomFillSync(content, at, 256);
    return packed([{ path: "b-1/big.bin", type: "File", content }]);
  };

  it("stops at the unpacked limit, long before a small pack has grown to its full size", async () => {
    const pack = bomb(), seen = { pieces: 0 };
    await expect(filesInPack(inPieces(pack, 1_000, seen), new Map(), ROOMY)).rejects.toThrow("unpacks to more");
    expect(pack.length).toBeLessThan(400_000);
    expect(seen.pieces).toBeLessThan(pack.length / 1_000 / 4);
  });

  it("refuses a pack that is packed twice", async () => {
    const twice = gzipSync(bomb());
    for (const size of [1, 1_000]) await expect(filesInPack(inPieces(twice, size), new Map(), ROOMY)).rejects.toThrow("TAR_ENTRY_INVALID");
  });

  it("stops at the entry limit", async () => {
    const many = packed(Array.from({ length: 1_000 }, (_, i) => file(`${i}.md`, "")));
    await expect(filesInPack(inPieces(many), new Map(), ROOMY)).rejects.toThrow("more entries");
  });
});

it("takes what may run from the commit's listing, not from the pack", async () => {
  const repo: Repo = { ...collection(12, 3), "skills/skill-0/run.sh": { content: "echo\n", executable: true } };
  const { result, raw } = await imported("a/b", repo, { pack: (entries) => new Response(packed(entries.map((entry) => ({ ...entry, mode: entry.path.endsWith("run.sh") ? 0o644 : 0o777 })))) });
  expect(raw).toEqual([]);
  expect((result as { skills: Array<{ files: Array<{ path: string; executable: boolean }> }> }).skills.flatMap((skill) => skill.files).filter((one) => one.executable).map((one) => one.path)).toEqual(["run.sh"]);
  expect(contentOf(result, "run.sh")).toBe("echo\n");
});
