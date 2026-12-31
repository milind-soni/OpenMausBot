// Every workflow says what its jobs may do with the repository's token. Nothing checks that a job asks for no more
// than it uses: a job that copies a `contents: write` block by mistake passes CI, and the token it holds can then push
// a branch, comment on a pull request or upload an asset that the job never meant to.
//
// A static read cannot tell what a third-party action needs (`contributor-assistant/github-action` writes a branch and
// comments, `dorny/paths-filter` only reads), so this guard does not guess from a job's steps. Instead it holds the
// workflows to what a reviewer can check by eye:
//   - every workflow states its permissions, so a new one cannot fall back to the default token;
//   - a job never holds a scope at write that the workflow does not also grant somewhere, and never holds more than
//     the project has agreed to at once;
//   - a job that writes to a scope must actually be one the project has already agreed this repository needs;
//   - `id-token: write` belongs to the job that publishes, and to no other.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

/** One workflow's permissions block: the scope names it grants, and the level of each. */
interface Grant { scope: string; level: string; job: string }

function workflows(): string[] {
  return readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).sort();
}

function textOf(name: string): string {
  return readFileSync(join(WORKFLOWS, name), "utf8");
}

/** The permissions a workflow declares, and the job each declaration belongs to. */
function grantsOf(name: string): Grant[] {
  const document = parse(textOf(name)) as { permissions?: unknown; jobs?: Record<string, { permissions?: unknown }> } | null;
  const grants: Grant[] = [];
  const read = (value: unknown, job: string) => {
    // `{}` grants nothing, and the scalar forms (`read-all`, `write-all`) grant every scope, which
    // no workflow here may use: a workflow that says `write-all` says nothing about what it needs.
    if (value === undefined || value === null) return;
    if (typeof value !== "object" || Array.isArray(value)) {
      grants.push({ scope: `(${typeof value === "string" ? value : JSON.stringify(value)})`, level: "write", job });
      return;
    }
    for (const [scope, level] of Object.entries(value as Record<string, unknown>)) {
      if (typeof level !== "string") continue;
      grants.push({ scope, level, job });
    }
  };
  read(document?.permissions, "(workflow)");
  for (const [job, body] of Object.entries(document?.jobs ?? {})) read(body?.permissions, job);
  return grants;
}

/** The jobs a workflow declares, by name. */
function jobsOf(name: string): string[] {
  const document = parse(textOf(name)) as { jobs?: Record<string, unknown> } | null;
  return Object.keys(document?.jobs ?? {});
}

/** What a job's own steps do, read as the text the runner sees, without its permissions block. */
function jobText(name: string, job: string): string {
  const document = parse(textOf(name)) as { jobs?: Record<string, { steps?: unknown[] }> } | null;
  const steps = document?.jobs?.[job]?.steps ?? [];
  return steps
    .map((step) => {
      const one = step as { run?: unknown; uses?: unknown; with?: unknown };
      return [one.run, one.uses, JSON.stringify(one.with ?? "")].filter((part) => typeof part === "string").join("\n");
    })
    .join("\n");
}

/**
 * The scopes this repository has agreed it needs at write level, and the job that may hold each one. A new grant
 * outside this list is a change someone has to look at, which is the point of the guard: the list is the record of
 * what was agreed, and adding to it is a deliberate act in the same commit.
 */
const AGREED_WRITE_SCOPES = new Set(["actions", "contents", "packages", "pull-requests", "statuses", "id-token"]);

/**
 * Jobs that need more than three scopes at once, and why. `contributor-assistant/github-action` writes the CLA
 * signatures branch, comments on the pull request, sets its status and reruns the action, so its one job holds four.
 */
const AGREED_BROAD_JOBS = new Set(["contributors.yml:cla"]);

/**
 * The jobs that may hold `id-token: write`, which is the token that proves a build to npm without a stored one.
 * Each package npm trusts has one job that publishes it (the app, and the SDK), so only those hold it.
 */
const APPROVED_OIDC_JOBS = new Set(["npm-package.yml:publish-npm", "mausbot-sdk.yml:publish"]);

/**
 * OIDC jobs that must also wait on a GitHub environment. npm's trusted publisher matches the workflow file and the
 * environment, not the ref, so the environment (limited to release tags, approved by the owner) is what keeps a copy of
 * the workflow on a branch from publishing.
 */
const OIDC_ENVIRONMENTS: Record<string, string> = { "npm-package.yml:publish-npm": "npm-release", "mausbot-sdk.yml:publish": "npm-sdk" };

/** What a scope lets a job do, so a grant can be matched against the step that uses it. Only scopes whose use is
 * visible in the step's own text can be checked; the rest are left to the agreed list above. The publishing patterns
 * match the command itself, not a mention of it in a comment, so a job that only talks about publishing is not
 * mistaken for one that does. */
const VISIBLE_USE: Record<string, RegExp> = {
  // `npm publish --dry-run` sends nothing, so a job that only dry-runs need not, and should not, hold the token.
  "id-token": /^\s*npm\s+publish\b(?![^\n#;&|]*[ \t]--dry-run(?=[ \t\n]|$))|^\s*twine\b|^\s*poetry\s+publish\b/m,
  // The image is pushed by the build action's own `push: true`, so that is what a publishing job shows. A job that
  // only names the registry is not one that pushes. The step's `with:` is read as JSON, so the flag reads
  // `"push":true` there and `push: true` in a shell script that runs the CLI itself.
  "packages": /"push":\s*true|^\s*push:\s*true\b/m,
};

describe("what a workflow may do with the token", () => {
  it("every workflow states its permissions, so none falls back to the default token", () => {
    for (const name of workflows()) {
      const document = parse(textOf(name)) as { permissions?: unknown } | null;
      expect(document?.permissions, `${name} must state its permissions`).toBeDefined();
    }
  });

  it("no job asks for a scope the repository has not agreed it needs", () => {
    for (const name of workflows()) {
      for (const grant of grantsOf(name)) {
        if (grant.level !== "write") continue;
        expect(AGREED_WRITE_SCOPES.has(grant.scope),
          `${name}: job "${grant.job}" asks for ${grant.scope}: write, which this repository has not agreed to. Add it to AGREED_WRITE_SCOPES in scripts/testing/workflow-permissions.test.ts once it is.`).toBe(true);
      }
    }
  });

  it("only the job that publishes to npm holds id-token: write", () => {
    for (const name of workflows()) {
      for (const grant of grantsOf(name)) {
        if (grant.scope !== "id-token" || grant.level !== "write") continue;
        // The token that proves the build to npm is held by one named job. A step whose
        // text mentions a publishing tool is not enough: `twine --version` publishes
        // nothing, and a job that says so is still a job that can mint a token.
        expect(APPROVED_OIDC_JOBS.has(`${name}:${grant.job}`),
          `${name}: job "${grant.job}" holds id-token: write, which only ${[...APPROVED_OIDC_JOBS].join(", ")} may hold.`).toBe(true);
      }
    }
  });

  it("no job holds more than three scopes at write, which is a token that can do almost anything", () => {
    for (const name of workflows()) {
      const byJob = new Map<string, string[]>();
      for (const grant of grantsOf(name)) {
        if (grant.level !== "write") continue;
        byJob.set(grant.job, [...(byJob.get(grant.job) ?? []), grant.scope]);
      }
      for (const [job, scopes] of byJob) {
        if (AGREED_BROAD_JOBS.has(`${name}:${job}`)) continue;
        expect(scopes.length, `${name}: job "${job}" holds ${scopes.join(", ")}`).toBeLessThanOrEqual(3);
      }
    }
  });

  it("a job that publishes a package holds the scope that publishes it", () => {
    // The publishing job is found by what it does, not by the permission it holds: a job
    // that lost `packages: write` still pushes an image, and with only `contents: read`
    // its unspecified packages permission becomes `none`, which cannot publish.
    for (const name of workflows()) {
      for (const job of jobsOf(name)) {
        const body = jobText(name, job);
        if (!VISIBLE_USE["packages"]!.test(body)) continue;
        const granted = grantsOf(name).find((grant) => grant.job === job && grant.scope === "packages");
        expect(granted?.level, `${name}: job "${job}" publishes a package but does not hold packages: write`).toBe("write");
      }
    }
  });

  it("a job that publishes to npm holds the token that proves it to npm", () => {
    // npm's trusted publishing takes an OIDC token instead of a stored one, so the job
    // that publishes needs `id-token: write` for the same reason it needs the scope.
    for (const name of workflows()) {
      for (const job of jobsOf(name)) {
        const body = jobText(name, job);
        if (!VISIBLE_USE["id-token"]!.test(body)) continue;
        const granted = grantsOf(name).find((grant) => grant.job === job && grant.scope === "id-token");
        expect(granted?.level, `${name}: job "${job}" publishes to npm but does not hold id-token: write`).toBe("write");
      }
    }
  });

  it("an npm dry run is not mistaken for a publish, and a real publish is not hidden by one", () => {
    const publishes = VISIBLE_USE["id-token"]!;
    expect(publishes.test('npm publish "$TARBALL" --dry-run --access public')).toBe(false);
    expect(publishes.test('npm publish a.tgz # --dry-run')).toBe(true);
    expect(publishes.test('npm publish a.tgz --dry-run=false')).toBe(true);
    expect(publishes.test('npm publish a.tgz && npm publish b.tgz --dry-run')).toBe(true);
    expect(publishes.test('npm publish "$TARBALL" --access public --provenance')).toBe(true);
    expect(publishes.test('npm publish a.tgz --dry-run\nnpm publish a.tgz')).toBe(true);
  });

  it("an OIDC job that must wait on an environment names it", () => {
    for (const [key, environment] of Object.entries(OIDC_ENVIRONMENTS)) {
      const [name, job] = key.split(":") as [string, string];
      const document = parse(textOf(name)) as { jobs?: Record<string, { environment?: unknown }> } | null;
      const named = document?.jobs?.[job]?.environment;
      expect(typeof named === "object" && named ? (named as { name?: unknown }).name : named, `${key} must run in environment ${environment}`).toBe(environment);
    }
  });

  it("every job that holds id-token: write also waits on an environment", () => {
    for (const key of APPROVED_OIDC_JOBS) expect(OIDC_ENVIRONMENTS[key], `${key} holds id-token: write, so it must name a GitHub environment`).toBeDefined();
  });

  it.skipIf(process.platform === "win32").each([
    ["behind", true], ["identical", true], ["ahead", false], ["diverged", false], ["unknown", false], ["api-error", false],
  ] as const)("the package tag guard enforces the main comparison for %s", (status, allowed) => {
    const workflow = parse(textOf("npm-package.yml"));
    const { steps } = workflow.jobs["publish-npm"];
    const named = (name: string) => steps.findIndex((step: { name?: string }) => step.name === name);
    const guard = steps[named("Check the tagged commit is on main")];
    expect(named("Check the tagged commit is on main")).toBeLessThan(named("Publish to npm"));
    expect(guard.if).toBeUndefined();
    expect(guard["continue-on-error"]).toBeUndefined();
    const stub = `gh() {
      [[ "$*" == "api repos/fixture/repo/compare/main...abc123 --jq .status" ]] || exit 2
      [[ "$STATUS" != api-error ]] || exit 3
      echo "$STATUS"
    }`;
    const result = spawnSync("bash", ["-c", stub + "\n" + guard.run], {
      env: { GITHUB_SHA: "abc123", GITHUB_REPOSITORY: "fixture/repo", GITHUB_REF_NAME: "v1", STATUS: status },
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(allowed ? 0 : status === "api-error" ? 3 : 1);
  });
});
