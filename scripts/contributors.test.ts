import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const { contributors } = await import("./contributors.mjs");
const body = "I have read the CLA Document and I hereby sign the CLA";
const person = { login: "member-of-fork", id: 12, type: "User" };
const repository = { id: 1, html_url: "https://example.test/base", default_branch: "main" };
const run = { repository, workflow_run: { event: "pull_request", head_sha: "head", head_repository: { id: 2, owner: { login: "fork" } }, head_branch: "topic/foo&base=other", pull_requests: [] } };
const comment = { id: 19, body, user: person, issue_url: "pr", created_at: "2026-01-01T00:00:00Z" };
const signing = { repository, issue: { number: 7, pull_request: {} }, comment, sender: person };

function fixture() {
  const pr = { state: "open", user: person, base: { repo: repository, sha: "main" }, head: { sha: "head", repo: { id: 2 } },
    author_association: "NONE", changed_files: 101, commits: 1, issue_url: "pr" };
  const state = { pr, comment, file: { filename: "public", previous_filename: "enterprise/old.ts" }, collision: false,
    authors: [person] as (typeof person | null)[], writes: [] as { path: string; data: Record<string, unknown> }[] };
  let signatures: { sha: string; content: string } | undefined;
  let exists = false;
  async function api(path: string, data?: Record<string, unknown>) {
    if (data) {
      state.writes.push({ path, data });
      if (path === "git/refs") exists = true;
      else if (path === "contents/.github/cla-signatures.json") {
        if (state.collision) {
          state.collision = false;
          signatures = { sha: "other", content: Buffer.from('{"signedContributors":[{"id":88}]}').toString("base64") };
          throw Object.assign(new Error("race"), { status: 409 });
        }
        signatures = { sha: "new", content: String(data.content) };
      } else if (path !== "statuses/head") throw new Error(path);
      return;
    }
    if (path === "pulls?per_page=100&page=1&state=open&head=fork%3Atopic%2Ffoo%26base%3Dother") return [{ number: 7 }];
    if (path === "pulls/7") return pr;
    if (path === "pulls/7/files?per_page=100&page=1") return Array(100).fill({ filename: "public" });
    if (path === "pulls/7/files?per_page=100&page=2") return [state.file];
    if (path === "pulls/7/commits?per_page=100&page=1") return state.authors.map(author => ({ author }));
    if (path === "issues/comments/19") return state.comment;
    if (path === "git/ref/heads/cla-signatures" && exists) return {};
    if (path === "contents/.github/cla-signatures.json?ref=cla-signatures" && signatures) return signatures;
    throw Object.assign(new Error(path), { status: 404 });
  }
  return { state, send: (event: unknown) => contributors(api, event, "trusted"), last: () => state.writes.at(-1)?.data,
    saved: () => signatures && JSON.parse(Buffer.from(signatures.content, "base64").toString()).signedContributors };
}

describe("enterprise CLA", () => {
  it("checks fork heads and renamed files on later pages and records the signer's stable ID once", async () => {
    const { send, state, last, saved } = fixture();
    await send(run);
    expect(last()?.state).toBe("failure");
    await send(signing);
    expect(state.writes.find(write => write.path === "git/refs")?.data).toEqual({ ref: "refs/heads/cla-signatures", sha: "trusted" });
    expect(saved()).toEqual([{ name: person.login, id: 12, repoId: 1, pullRequestNo: 7, created_at: comment.created_at, comment_id: 19 }]);
    expect(last()?.state).toBe("success");
    await send(signing);
    await send(run);
    expect(last()?.state).toBe("success");
    expect(state.writes.filter(write => write.data.content)).toHaveLength(1);
  });

  it("preserves concurrent signatures and requires each co-contributor", async () => {
    const { send, state, last, saved } = fixture();
    state.collision = true;
    state.authors.push({ ...person, id: 77, login: "other" });
    state.pr.commits++;
    await send(signing);
    expect(saved().map((entry: { id: number }) => entry.id)).toEqual([88, 12]);
    expect(last()?.state).toBe("failure");
    expect(last()?.description).toContain("other");
  });

  it("ignores ordinary files, stale heads, members, issues and quoted or edited consent", async () => {
    const { send, state, saved } = fixture();
    await send({ ...signing, comment: { ...comment, body: "> " + body } });
    await send({ ...signing, issue: { number: 7 } });
    await send({ ...run, workflow_run: { ...run.workflow_run, head_repository: { ...run.workflow_run.head_repository, id: 3 } } });
    state.pr.author_association = "MEMBER";
    await send(signing);
    state.pr.author_association = "NONE";
    state.file.previous_filename = "enterprise-other/file";
    await send(signing);
    expect(state.writes).toEqual([]);
    state.file.filename = "enterprise/real";
    for (const edit of [{ body: "withdrawn" }, { issue_url: "other" }, { user: { ...person, id: 999 } }]) {
      state.comment = { ...comment, ...edit };
      await send(signing);
      expect(saved()).toBeUndefined();
    }
  });

  it("never signs for unidentified authors or incomplete file lists", async () => {
    const { send, state, saved, last } = fixture();
    state.authors = [null];
    await send(signing);
    expect(last()?.state).toBe("failure");
    state.pr.changed_files++;
    await expect(send(signing)).rejects.toThrow("Incomplete PR data");
    expect(saved()).toBeUndefined();
  });

  it("only executes the trusted default-branch script and restricts writes to the signing job", () => {
    const workflow = parse(readFileSync(new URL("../.github/workflows/contributors.yml", import.meta.url), "utf8"));
    const phones = parse(readFileSync(new URL("../.github/workflows/phones.yml", import.meta.url), "utf8"));
    expect(workflow.on).toEqual({ workflow_run: { workflows: [phones.name], types: ["requested"] }, issue_comment: { types: ["created"] } });
    for (const job of ["check", "sign"]) {
      expect(workflow.jobs[job].permissions).toEqual({ contents: job === "sign" ? "write" : "read", "pull-requests": "read", statuses: "write" });
      const steps = workflow.jobs[job].steps;
      expect(steps).toHaveLength(2);
      expect(steps[0].with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
      expect(steps[1].run).toBe("node scripts/contributors.mjs");
    }
  });
});
