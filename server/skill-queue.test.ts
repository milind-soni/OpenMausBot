import { beforeEach, describe, expect, it } from "vitest";

import { provideGithubSignIn } from "./github/token.ts";
import { fetchSkillFromSource } from "./skill-fetch.ts";
import { fakeGitHub, type FakeRepoEntry } from "./testing/fake-github.ts";

type Repo = Record<string, FakeRepoEntry>;
type Answer = (path: string, nth: number) => Response | undefined;

/** Too much else beside the skills for a pack. */
const BESIDE: Repo = { "media/film.mp4": Buffer.alloc(33 * 1_048_576) };
const name = (i: number) => `skill-${String(i).padStart(2, "0")}`;
const collection = (skills: number, files: number, content: (i: number, j: number) => FakeRepoEntry = (i, j) => `# ${i} ${j}\n`): Repo => Object.fromEntries(
  Array.from({ length: skills }, (_, i) => [
    [`skills/${name(i)}/SKILL.md`, `---\nname: ${name(i)}\ndescription: Does things.\n---\n`] as const,
    ...Array.from({ length: files - 1 }, (_none, j) => [`skills/${name(i)}/ref-${String(j).padStart(2, "0")}.md`, content(i, j)] as const),
  ]).flat());

beforeEach(() => provideGithubSignIn(null));

async function imported(repo: Repo, { source = "a/b", answer = () => undefined, cancel, truncated }: { source?: string; answer?: Answer; cancel?: AbortSignal; truncated?: boolean } = {}) {
  const github = fakeGitHub({ "a/b": repo }, { truncated });
  const asked = new Map<string, number>();
  let now = 0, most = 0, downloads = 0;
  const fetcher = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "raw.githubusercontent.com") return github.fetch(input, init);
    const path = url.pathname.split("/").slice(4).join("/"), nth = asked.get(path) ?? 0;
    asked.set(path, nth + 1);
    downloads++;
    most = Math.max(most, ++now);
    try {
      await new Promise((resolve) => setTimeout(resolve, (asked.size * 7) % 5));
      return answer(path, nth) ?? await github.fetch(input, init);
    } finally { now--; }
  }) as typeof fetch;
  const result = await fetchSkillFromSource(source, fetcher, cancel, async () => ({ token: null }));
  const skills = "skills" in result ? result.skills.map((skill) => ({ name: skill.source.split("/").at(-1), files: skill.files.map((file) => file.path) })) : [];
  return { result, skills, asked, most, downloads };
}

describe("files that come one by one", () => {
  it.each([["with the whole listing", false], ["folder by folder", true]])("come sixteen at once and stay in order, %s", async (_name, truncated) => {
    const { skills, most, downloads } = await imported({ ...collection(12, 20), ...BESIDE }, { truncated });
    expect(most).toBe(16);
    expect(downloads).toBe(240);
    expect(skills.map((skill) => skill.name)).toEqual(Array.from({ length: 12 }, (_, i) => name(i)));
    expect(skills[3]!.files).toEqual(["SKILL.md", ...Array.from({ length: 19 }, (_, j) => `ref-${String(j).padStart(2, "0")}.md`)]);
  });

  it("come sixteen at once for a link to one skill", async () => {
    const { skills, most } = await imported(collection(1, 40), { source: "https://github.com/a/b/tree/main/skills/skill-00" });
    expect([skills.length, skills[0]!.files.length, most]).toEqual([1, 40, 16]);
  });

  it("are asked for once more when one fails, and only what still fails ends the import", async () => {
    const repo = { ...collection(6, 6), ...BESIDE }, broken = "skills/skill-02/ref-01.md";
    const passing = await imported(repo, { answer: (path, nth) => path === broken && nth === 0 ? new Response("", { status: 502 }) : undefined });
    expect(passing.skills).toHaveLength(6);
    const changed = await imported(repo, { answer: (path, nth) => path === broken && nth === 0 ? new Response("else") : undefined });
    expect(changed.skills).toHaveLength(6);
    const failing = await imported(repo, { answer: (path) => path === broken ? new Response("", { status: 502 }) : undefined });
    expect(failing.result).toEqual({ error: "download failed (502)" });
    expect(failing.downloads).toBeLessThan(40);
  });

  it("stop when the import is cancelled", async () => {
    const cancel = new AbortController();
    let after = 0;
    const { result } = await imported({ ...collection(12, 10), ...BESIDE }, { cancel: cancel.signal, answer: (path) => {
      if (cancel.signal.aborted) after++;
      if (path.includes("skill-02")) cancel.abort(new Error("cancelled"));
      return undefined;
    } });
    expect(result).toEqual({ error: "cancelled" });
    expect(after).toBeLessThan(16);
  });

  it.each<[string, Repo, number]>([
    ["downloads", collection(40, 30), 33],
    ["bytes", collection(10, 9, (i, j) => Buffer.alloc(1_000_000, `${i}${j}`)), 8],
  ])("keep the skills that were complete when the %s run out", async (_name, repo, complete) => {
    const { skills, downloads } = await imported({ ...repo, ...BESIDE });
    expect(skills.map((skill) => skill.name)).toEqual(Array.from({ length: complete }, (_, i) => name(i)));
    expect(downloads).toBeLessThanOrEqual(1_000);
  });
});
