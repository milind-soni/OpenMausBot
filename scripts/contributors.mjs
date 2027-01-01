import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const agreement = "I have read the CLA Document and I hereby sign the CLA";
const exempt = new Set(["milind-soni", "dependabot[bot]", "renovate[bot]", "github-actions[bot]"]);
const branch = "cla-signatures";
const file = "contents/.github/cla-signatures.json";

async function github(path, body, method = body ? "POST" : "GET") {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    method, redirect: "error", headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Object.assign(new Error(`GitHub ${method} ${path} failed (${response.status})`), { status: response.status });
  return response.json();
}

async function list(api, path, total, params = {}) {
  const rows = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ per_page: "100", page: String(page), ...params });
    const batch = await api(`${path}?${query}`);
    rows.push(...batch);
    if (batch.length < 100 || rows.length === total) break;
  }
  if (total !== undefined && rows.length !== total) throw new Error("Incomplete PR data. Review the CLA manually.");
  return rows;
}

async function optional(api, path) {
  try {
    return await api(path);
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

async function signatures(api, record, trustedSha) {
  for (let attempt = 0; ; attempt++) {
    const current = await optional(api, `${file}?ref=${branch}`);
    const data = current ? JSON.parse(Buffer.from(current.content, "base64").toString()) : { signedContributors: [] };
    const signed = new Set(data.signedContributors.map(person => String(person.id)));
    if (!record || signed.has(String(record.id))) return signed;
    try {
      if (!current && !await optional(api, `git/ref/heads/${branch}`)) {
        await api("git/refs", { ref: `refs/heads/${branch}`, sha: trustedSha });
      }
      data.signedContributors.push(record);
      await api(file, {
        message: `Record enterprise CLA signature from #${record.pullRequestNo}`, branch, sha: current?.sha,
        content: Buffer.from(JSON.stringify(data, null, 2) + "\n").toString("base64"),
      }, "PUT");
      return signed.add(String(record.id));
    } catch (error) {
      if (attempt >= 3 || ![409, 422].includes(error.status)) throw error;
    }
  }
}

async function check(api, event, number, trustedSha) {
  const pr = await api(`pulls/${number}`);
  if (pr.state !== "open" || pr.base.repo.id !== event.repository.id || ["OWNER", "MEMBER"].includes(pr.author_association)) return;
  const run = event.workflow_run;
  if (run && (run.head_sha !== pr.head.sha || run.head_repository?.id !== pr.head.repo?.id)) return;
  const files = await list(api, `pulls/${number}/files`, pr.changed_files);
  if (!files.some(f => [f.filename, f.previous_filename].some(name => name?.startsWith("enterprise/")))) return;

  const context = "CLA for enterprise/ changes";
  const target_url = `${event.repository.html_url}/blob/${event.repository.default_branch}/CLA.md`;
  const status = (state, description) => api(`statuses/${pr.head.sha}`, { context, target_url, state, description });
  await status("pending", "Checking enterprise contributor signatures");
  const commits = await list(api, `pulls/${number}/commits`, pr.commits);
  const people = new Map();
  for (const user of [pr.user, ...commits.map(commit => commit.author)]) {
    if (!user?.id) return status("failure", "A commit has no linked GitHub author. Link the account to check the CLA.");
    if (!exempt.has(user.login)) people.set(user.id, user.login);
  }
  let record;
  if (event.comment && people.has(event.sender.id)) {
    const comment = await api(`issues/comments/${event.comment.id}`);
    if (comment.body === agreement && comment.user.id === event.sender.id && comment.issue_url === pr.issue_url && comment.user.type === "User") {
      record = { name: comment.user.login, id: comment.user.id, comment_id: comment.id, created_at: comment.created_at,
        repoId: event.repository.id, pullRequestNo: number };
    }
  }
  const latest = await api(`pulls/${number}`);
  if (latest.state !== "open" || latest.head.sha !== pr.head.sha || latest.base.sha !== pr.base.sha) return;
  const signed = await signatures(api, record, trustedSha);
  const missing = [...people].filter(([id]) => !signed.has(String(id))).map(([, name]) => name);
  if (missing.length) return status("failure", `See CLA.md for signing instructions. Missing: ${missing.join(", ")}`.slice(0, 140));
  return status("success", "Enterprise contributor agreement satisfied");
}

export async function contributors(api, event, trustedSha) {
  if (event.issue?.pull_request && event.comment?.body === agreement && event.comment.user.id === event.sender.id) {
    return check(api, event, event.issue.number, trustedSha);
  }
  const run = event.workflow_run;
  if (run?.event !== "pull_request" || !run.head_repository?.id) return;
  // GitHub leaves workflow_run.pull_requests empty for forks.
  const owner = run.head_repository.owner?.login ?? run.head_repository.full_name?.split("/")[0];
  if (!run.pull_requests?.length && (!owner || !run.head_branch)) throw new Error("Missing PR head identity");
  const pulls = run.pull_requests?.length ? run.pull_requests
    : await list(api, "pulls", undefined, { state: "open", head: `${owner}:${run.head_branch}` });
  for (const { number } of pulls) await check(api, event, number, trustedSha);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await contributors(github, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), process.env.GITHUB_SHA);
}
