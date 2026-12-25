import { describe, expect, it } from "vitest";

import { importedSkillRequest, skillRequestData } from "./skill-request-card.ts";
import { learnSource } from "./skill-learn.ts";
import { REVIEW_SOURCE } from "./skill-review.ts";
import { fakeGitHub } from "./testing/fake-github.ts";

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\n# ${name}\n`;
const github = fakeGitHub({
  "acme/skills": {
    "skills/pdf/SKILL.md": SKILL("pdf"),
    "skills/pdf/references/forms.md": "# Forms\n",
    "skills/pdf/scripts/fill.py": { content: "print('fill')\n", executable: true },
    "skills/docx/SKILL.md": SKILL("docx"),
  },
  "acme/notes": { "references/forms.md": "# Forms\n" },
});
const importing = (source?: string) => importedSkillRequest({ action: "import", skill_name: "ignored", ...(source ? { source } : {}) }, github.fetch);

describe("importedSkillRequest", () => {
  it("leaves every action but import as it came", async () => {
    const body = { action: "create", skill_md: SKILL("pdf"), source: "conversation" };
    expect(await importedSkillRequest(body, github.fetch)).toBe(body);
    expect(github.requests).toEqual([]);
  });

  it("turns an import into a create with the fetched SKILL.md, its references and its source, and says what was left behind", async () => {
    const body = await importing("https://github.com/acme/skills/tree/main/skills/pdf");
    expect(body).toMatchObject({
      action: "create",
      skill_name: undefined,
      skill_md: SKILL("pdf"),
      references: [{ path: "references/forms.md", content: "# Forms\n" }],
      source: "github.com/acme/skills@main/skills/pdf",
      gist: expect.stringMatching(/Not brought in \(only SKILL\.md and references\/\*\.md are\): scripts\/fill\.py$/),
    });
  });

  it("refuses with a clear error when the source is missing, wrong, has several skills or none", async () => {
    expect(await importing()).toEqual({ importError: expect.stringContaining("needs source") });
    expect(await importing("not a link")).toEqual({ importError: expect.stringMatching(/^Could not import a skill from not a link: /) });
    expect(await importing("acme/skills")).toEqual({ importError: expect.stringContaining("acme/skills has 2 skills (") });
    expect(await importing("acme/notes")).toEqual({ importError: expect.stringMatching(/^Could not import a skill from acme\/notes: /) });
  });

  it("imports an mcp: source through the bot's MCP fetcher, never GitHub, and says what it left behind", async () => {
    const asked: string[] = [];
    const source = "mcp:docs:skill://pdf/SKILL.md";
    const before = github.requests.length;
    const body = await importedSkillRequest({ action: "import", source }, github.fetch, undefined, undefined, async (wanted) => {
      asked.push(wanted);
      return { skills: [{ source: wanted, files: [{ path: "SKILL.md", content: Buffer.from(SKILL("pdf")) }, { path: "references/forms.md", content: Buffer.from("# Forms\n") }], skipped: [{ path: "scripts/fill.py" }] }] };
    });
    expect(asked).toEqual([source]);
    expect(github.requests.length).toBe(before);
    expect(body).toMatchObject({
      action: "create",
      skill_md: SKILL("pdf"),
      references: [{ path: "references/forms.md", content: "# Forms\n" }],
      source,
      gist: expect.stringMatching(/Not brought in \(only SKILL\.md and references\/\*\.md are\): scripts\/fill\.py$/),
    });
    const noted = await importedSkillRequest({ action: "import", source }, github.fetch, undefined, undefined, async (wanted) =>
      ({ skills: [{ source: wanted, files: [{ path: "SKILL.md", content: Buffer.from(SKILL("pdf")) }], skipped: [], note: "Its allowed-tools was left out." }] }));
    expect(noted).toMatchObject({ gist: `Imported from ${source}. Its allowed-tools was left out.` });
    expect(await importedSkillRequest({ action: "import", source }, github.fetch, undefined, undefined, async () => ({ error: "its SKILL.md frontmatter differs from the one the server lists for it" })))
      .toEqual({ importError: `Could not import a skill from ${source}: its SKILL.md frontmatter differs from the one the server lists for it` });
    expect(await importedSkillRequest({ action: "import", source }, github.fetch)).toEqual({ importError: expect.stringMatching(/^Could not import a skill from mcp:docs:/) });
  });

  it("stops fetching once the turn's signal aborts", async () => {
    const turnEnded = new AbortController();
    turnEnded.abort();
    const before = github.requests.length;
    const body = await importedSkillRequest({ action: "import", source: "https://github.com/acme/skills/tree/main/skills/pdf" }, github.fetch, turnEnded.signal);
    expect(body).toEqual({ importError: expect.stringMatching(/^Could not import a skill from /) });
    expect(github.requests.length).toBe(before);
  });

  it("cancels a fetch that is still running when the turn ends", async () => {
    const turnEnded = new AbortController();
    let calls = 0;
    const slowGitHub: typeof fetch = (_input, init) => {
      calls += 1;
      queueMicrotask(() => turnEnded.abort());
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    };
    const body = await importedSkillRequest({ action: "import", source: "https://github.com/acme/skills/tree/main/skills/pdf" }, slowGitHub, turnEnded.signal);
    expect(body).toEqual({ importError: expect.stringMatching(/^Could not import a skill from /) });
    expect(calls).toBe(1);
  });

  it("forwards a sign-in getter onto GitHub API requests and leaves raw downloads anonymous", async () => {
    const token = "gho_syntheticSkillImportToken";
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return github.fetch(input, init);
    };
    const body = await importedSkillRequest(
      { action: "import", source: "https://github.com/acme/skills/tree/main/skills/pdf" },
      fetcher,
      undefined,
      async () => ({ token }),
    );
    expect(body).toMatchObject({ action: "create", skill_md: SKILL("pdf") });
    const api = calls.filter((call) => call.url.startsWith("https://api.github.com/"));
    const raw = calls.filter((call) => call.url.startsWith("https://raw.githubusercontent.com/"));
    expect(api.length).toBeGreaterThan(0);
    expect(raw.length).toBeGreaterThan(0);
    expect(api.every((call) => call.headers.get("authorization") === `Bearer ${token}`)).toBe(true);
    expect(raw.every((call) => call.headers.get("authorization") === null)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(token);
    expect(calls.every((call) => !call.url.includes(token))).toBe(true);
  });
});

describe("skillRequestData", () => {
  const staged = (source: string) => ({
    id: "stage-1", action: "update" as const, name: "pdf", gist: "Notes the form step.", source,
    files: [{ path: "SKILL.md", content: SKILL("pdf") }, { path: "references/forms.md", content: "# Forms\n" }],
    sha256: "a".repeat(64), referencesSha256: "b".repeat(64), warnings: [],
  });
  const previous = { preview: SKILL("old"), source: "conversation" };

  it("leaves the SKILL.md out of the automatic review's own receipt, keeping what Undo and Share use (#5524)", () => {
    const receipt = skillRequestData({ botId: "b", threadId: "t", staged: staged(learnSource(REVIEW_SOURCE)), applied: true, previous });
    expect(receipt.preview).toBeUndefined();
    expect(receipt.references).toBeUndefined();
    expect(receipt).toMatchObject({ name: "pdf", gist: "Notes the form step.", sha256: "a".repeat(64), referencesSha256: "b".repeat(64), previous });
  });

  it("still shows the whole SKILL.md on a review's proposal, and on a receipt for a change the bot made itself", () => {
    expect(skillRequestData({ botId: "b", threadId: "t", staged: staged(learnSource(REVIEW_SOURCE)) }).preview).toBe(SKILL("pdf"));
    const own = skillRequestData({ botId: "b", threadId: "t", staged: staged("conversation"), applied: true, previous });
    expect(own.preview).toBe(SKILL("pdf"));
    expect(own.references).toEqual([{ path: "references/forms.md", content: "# Forms\n" }]);
  });
});
