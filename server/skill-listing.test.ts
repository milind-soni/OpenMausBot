import { describe, expect, it } from "vitest";

import { provideGithubSignIn } from "./github/token.ts";
import { fetchSkillFromSource } from "./skill-fetch.ts";
import { entriesBelow, readWholeListing } from "./skill-listing.ts";
import { fakeGitHub } from "./testing/fake-github.ts";

const sha = "a".repeat(40);
interface Listed { path: string; mode: string; type: string; sha: string; size?: number; url: string }
const file = (path: string, size = 3): Listed => ({ path, mode: "100644", type: "blob", sha, size, url: `https://api.github.com/${sha}` });
const folder = (path: string): Listed => ({ path, mode: "040000", type: "tree", sha, url: `https://api.github.com/${sha}` });

async function* inPieces(text: string, size: number, seen = { pieces: 0 }) {
  const bytes = new TextEncoder().encode(text);
  for (let at = 0; at < bytes.length; at += size) {
    seen.pieces++;
    yield bytes.subarray(at, at + size);
  }
}

describe("a repository's whole listing", () => {
  const TRICKY = ['quote"},{"path":"quote.md', "back\\\\slash\\\\.md", "émoji 😀.md", '"}],"truncated":true}', 'end"},{'];
  const tree = [
    file("README.md"), folder("many"), ...Array.from({ length: 9_000 }, (_, i) => file(`many/${i}-${TRICKY[i % TRICKY.length]}`, i)),
    folder("skills"), folder("skills/one"), file("skills/one/SKILL.md"), folder("skills/one/deep"), file("skills/one/deep/x.md"), file("skills/z.md"),
  ];

  it.each([["compact", undefined], ["indented", 2]])("comes in whole from %s JSON in pieces of any size", async (_name, indent) => {
    const json = JSON.stringify({ sha, url: "https://api.github.com/", tree, truncated: false }, null, indent);
    for (const size of [997, 65_536, json.length * 2]) {
      const listing = (await readWholeListing(inPieces(json, size)))!;
      expect(listing.entries).toBe(tree.length);
      expect(listing.bytes).toBe(tree.reduce((sum, entry) => sum + (entry.size ?? 0), 0));
      expect(entriesBelow(listing, "").map(({ path }) => path)).toEqual(tree.map(({ path }) => path));
      expect(entriesBelow(listing, "skills/one").map(({ path, kind }) => [path, kind])).toEqual([["SKILL.md", "file"], ["deep", "folder"], ["deep/x.md", "file"]]);
      expect(entriesBelow(listing, "skill")).toEqual([]);
    }
  });

  it.each([
    ["at its end", { sha, tree, truncated: true }],
    ["at its start", { truncated: true, sha, tree }],
  ])("is null when GitHub cut it off and says so %s", async (_name, listing) => {
    expect(await readWholeListing(inPieces(JSON.stringify(listing), 65_536))).toBeNull();
  });

  it("is refused when it breaks off, or holds something else", async () => {
    const json = JSON.stringify({ sha, tree, truncated: false });
    await expect(readWholeListing(inPieces(json.slice(0, -40), 65_536))).rejects.toThrow();
    const seen = { pieces: 0 };
    await expect(readWholeListing(inPieces(json.replaceAll('"type":"blob"', '"type":7'), 65_536, seen))).rejects.toThrow();
    expect(seen.pieces).toBeLessThan(json.length / 65_536 / 2);
    await expect(readWholeListing(inPieces(JSON.stringify({ sha, tree: [folder("")] }), 65_536))).rejects.toThrow();
  });

  it("goes into a folder once however often it is listed", async () => {
    const nested = Array.from({ length: 20 }, (_, i) => folder(Array.from({ length: i + 1 }, () => "a").join("/")));
    const listing = (await readWholeListing(inPieces(JSON.stringify({ sha, tree: nested.flatMap((one) => [one, one]) }), 65_536)))!;
    expect(entriesBelow(listing, "")).toHaveLength(40);
  });
});

it("finds the skills of a big repository in three requests", async () => {
  provideGithubSignIn(null);
  const long = "a-long-folder-name-".repeat(10) + "/" + "another-".repeat(20);
  const github = fakeGitHub({ "a/b": {
    ...Object.fromEntries(Array.from({ length: 9_000 }, (_, i) => [`src/${i % 90}/${long}/${i}.ts`, ""])),
    ".agents/skills/one/SKILL.md": "---\nname: one\ndescription: Does one thing.\n---\n",
  } });
  let listed = 0;
  const api: string[] = [];
  const fetcher = (async (input, init) => {
    const response = await github.fetch(input, init);
    if (String(input).startsWith("https://api.github.com/")) api.push(String(input));
    if (String(input).includes("/git/trees/")) listed = (await response.clone().arrayBuffer()).byteLength;
    return response;
  }) as typeof fetch;
  expect(await fetchSkillFromSource("a/b", fetcher, undefined, async () => ({ token: null }))).toMatchObject({ skills: [{ source: "github.com/a/b/.agents/skills/one" }] });
  expect(listed).toBeGreaterThan(4 * 1_048_576);
  expect(api).toHaveLength(3);
});
