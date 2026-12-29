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

async function imported(repo: Repo, { source = "a/b", answer = () => undefined, idle = () => {}, cancel, truncated }: { source?: string; answer?: Answer; idle?: () => void; cancel?: AbortSignal; truncated?: boolean } = {}) {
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
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, (asked.size * 7) % 5);
        init!.signal!.addEventListener("abort", () => { clearTimeout(timer); reject(init!.signal!.reason as Error); }, { once: true });
      });
      return answer(path, nth) ?? await github.fetch(input, init);
    } finally { if (--now === 0) idle(); }
  }) as typeof fetch;
  const result = await fetchSkillFromSource(source, fetcher, cancel, async () => ({ token: null }));
  const atEnd = downloads;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const running = now;
  await new Promise((resolve) => setTimeout(resolve, 15));
  const skills = "skills" in result ? result.skills.map((skill) => ({ name: skill.source.split("/").at(-1), files: skill.files.map((file) => file.path) })) : [];
  return { result, skills, asked, most, downloads, after: { running, started: downloads - atEnd } };
}

const refused = (status: number) => () => new Response("", { status });
const broken = (code: string) => () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code }) }); };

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

  const FILE = "skills/skill-05/ref-01.md";
  it.each<[string, () => Response]>([
    ["a server's own fault", refused(502)],
    ["a reset connection", broken("ECONNRESET")],
    ["a connection closed halfway", broken("UND_ERR_SOCKET")],
  ])("are asked for a second time after %s, and never a third", async (_name, fail) => {
    const repo = { ...collection(8, 6), ...BESIDE };
    const once = await imported(repo, { answer: (path, nth) => path === FILE && nth === 0 ? fail() : undefined });
    expect([once.skills.length, once.asked.get(FILE), once.downloads]).toEqual([8, 2, 49]);
    const always = await imported(repo, { answer: (path) => path === FILE ? fail() : undefined });
    expect(always.result).toHaveProperty("error");
    expect(always.asked.get(FILE)).toBe(2);
    expect(always.after).toEqual({ running: 0, started: 0 });
  });

  it.each<[string, () => Response, string]>([
    ["404", refused(404), "download failed (404)"],
    ["403", refused(403), "download failed (403)"],
    ["429", refused(429), "download failed (429)"],
    ["a redirect", () => { throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") }); }, "fetch failed"],
    ["a connection that times out", broken("UND_ERR_CONNECT_TIMEOUT"), "fetch failed"],
    ["a timeout of the operating system", broken("ETIMEDOUT"), "fetch failed"],
    ["a file past its limit", () => new Response(new Uint8Array(3 * 1_048_576)), "size limit"],
    ["a file that isn't the commit's", () => new Response("else"), "does not match commit"],
  ])("are asked for once after %s", async (_name, fail, message) => {
    const { result, asked, after } = await imported({ ...collection(8, 6), ...BESIDE }, { answer: (path) => path === FILE ? fail() : undefined });
    expect(result).toEqual({ error: expect.stringContaining(message) });
    expect(asked.get(FILE)).toBe(1);
    expect(after).toEqual({ running: 0, started: 0 });
  });

  it("are not asked for any more once one isn't the commit's, while an earlier one is still coming in", async () => {
    const repo = { ...collection(12, 20), ...BESIDE }, first = "skills/skill-00/SKILL.md", later = "skills/skill-01/ref-00.md";
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const slow = () => new Response(new ReadableStream({ async pull(body) { await held; body.enqueue(Buffer.from(String(repo[first]))); body.close(); } }));
    const { result, downloads } = await imported(repo, {
      answer: (path) => path === first ? slow() : path === later ? new Response("else") : undefined,
      idle: () => finish(),
    });
    expect(result).toEqual({ error: expect.stringMatching(/^ref-00\.md does not match commit/) });
    expect(downloads).toBeLessThan(80);
  });

  it.each<[string, () => Response]>([["answers 503", refused(503)], ["breaks every connection", broken("ECONNRESET")]])("are asked for once when GitHub %s", async (_name, fail) => {
    const { result, asked, downloads } = await imported({ ...collection(12, 10), ...BESIDE }, { answer: fail });
    expect(result).toHaveProperty("error");
    expect(Math.max(...asked.values())).toBe(1);
    expect(downloads).toBeLessThanOrEqual(16);
  });

  it("stop when the import is cancelled", async () => {
    const cancel = new AbortController();
    const { result, after, downloads } = await imported({ ...collection(12, 10), ...BESIDE }, { cancel: cancel.signal, answer: (path) => {
      if (path.includes("skill-02")) cancel.abort(new Error("cancelled"));
      return undefined;
    } });
    expect(result).toEqual({ error: "cancelled" });
    expect(downloads).toBeLessThan(60);
    expect(after).toEqual({ running: 0, started: 0 });
  });

  it.each<[string, Repo, number]>([
    ["downloads", collection(40, 30), 33],
    ["bytes", collection(10, 9, (i, j) => Buffer.alloc(1_000_000, `${i}${j}`)), 8],
  ])("keep the skills that were complete when the %s run out", async (_name, repo, complete) => {
    const { skills, downloads, after } = await imported({ ...repo, ...BESIDE });
    expect(skills.map((skill) => skill.name)).toEqual(Array.from({ length: complete }, (_, i) => name(i)));
    expect(downloads).toBeLessThanOrEqual(1_000);
    expect(after).toEqual({ running: 0, started: 0 });
  });

  it("never go past the limit on downloads with second tries", async () => {
    const { skills, downloads } = await imported({ ...collection(40, 25), ...BESIDE }, { answer: (path, nth) => path.endsWith("ref-10.md") && nth === 0 ? refused(502)() : undefined });
    expect(downloads).toBe(1_000);
    expect(skills.length).toBeGreaterThan(30);
    expect(skills.every((skill) => skill.files.length === 25)).toBe(true);
  });
});
