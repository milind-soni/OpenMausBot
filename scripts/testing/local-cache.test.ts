// The repo's own scratch: a contributor's tool caches and temp files belong inside the checkout, not in %TEMP% or
// %LOCALAPPDATA%. `target/` is that place, and it must stay out of git: the caches inside it are large, personal and
// machine-specific, and a contributor who builds once should not see a folder full of files in `git status`.
//
// The script below is the one way to point a tool at it: `pnpm env:local` (or `scripts/local-cache.ps1`) sets TMPDIR,
// TEMP and TMP and every tool's cache directory into `target/`, so a build on a small disk never fills the system
// drive and a Windows machine never writes outside the checkout.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");

/** A gitignore line that covers the repo's own target folder, with or without a leading slash. */
function ignoresTarget(line: string): boolean {
  const trimmed = line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed === "target" || trimmed === "target/**";
}

describe("the repo's own scratch folder", () => {
  it("is ignored by git, so a build never fills the status with caches", () => {
    expect(gitignore.split(/\r?\n/).some(ignoresTarget), "add target/ to .gitignore").toBe(true);
  });

  it("is not tracked, so no copy of a cache ever enters a pull request", () => {
    const tracked = execFileSync("git", ["ls-files", "target"], { cwd: ROOT, encoding: "utf8" });
    expect(tracked.trim()).toBe("");
  });
});

describe("the script that points a tool at it", () => {
  const script = join(ROOT, "scripts", "local-cache.ps1");

  it("exists, so there is one way to do this", () => {
    expect(existsSync(script)).toBe(true);
  });

  it("sends the temp directory and every tool cache into the repo", () => {
    const text = readFileSync(script, "utf8");
    for (const name of ["TMPDIR", "TEMP", "TMP", "npm_config_cache", "PNPM_HOME", "PIP_CACHE_DIR", "CARGO_HOME", "GOCACHE", "XDG_CACHE_HOME", "COREPACK_HOME", "VITEST_CACHE_DIR"]) {
      // The name has to be assigned, not merely mentioned: the file's own comment names
      // %TEMP%, and TMP is a substring of TMPDIR, so a search for the text finds both
      // even when the assignment is gone.
      expect(text, `${name} must be assigned`).toMatch(new RegExp(`^\\$env:${name}\\s*=`, "m"));
    }
    // Nothing may point at the system temp or the local app data. Only the assignments
    // count: the file's own comment names them while saying they are not used.
    const assignments = text.split(/\r?\n/).filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(assignments).not.toMatch(/LOCALAPPDATA/);
    expect(assignments).not.toMatch(/%TEMP%/);
    // Every path it sets has to be inside the checkout, except the ones that have to stay where they are.
    for (const line of assignments.split(/\r?\n/).filter((line) => line.includes("$env:") && !line.includes("GH_CONFIG_DIR"))) {
      expect(line, `every path must come from $repo, $tmp or $cache: ${line.trim()}`).toMatch(/\$(repo|tmp|cache)/);
    }
  });

  it("leaves the Rust toolchain home where it is, because that holds the installed toolchains", () => {
    // rustup's home is the toolchain itself, not a cache of downloads, so pointing it
    // at an empty folder leaves a checkout with no default toolchain.
    const text = readFileSync(script, "utf8");
    expect(text, "the rust toolchain home must not be redirected").not.toMatch(/^\$env:RUSTUP_HOME\s*=/m);
  });

  it("leaves the GitHub CLI's own config folder where the login is", () => {
    // The server reads the folder the GitHub CLI keeps its login in to tell whether the person is signed in.
    // Pointing XDG_CONFIG_HOME at the checkout would hide a login that sits in %AppData%, so the script names the
    // folder the CLI already uses instead of moving it.
    const text = readFileSync(script, "utf8");
    expect(text, "the GitHub CLI's config folder must be named").toContain("GH_CONFIG_DIR");
    expect(text, "the folder must be the one the CLI already uses").toContain("GitHub CLI");
    expect(text, "the login must stay where it is").not.toMatch(/XDG_CONFIG_HOME\s*=\s*Join-Path \$cache/);
  });

  it("runs a command in the configured environment, so the setting reaches the work", () => {
    // A script run as `.\scripts\local-cache.ps1` sets the variables in a process that then ends. The script has to
    // offer a way to run the work in the environment it set up.
    const text = readFileSync(script, "utf8");
    expect(text, "the script must take a command to run").toMatch(/\$args/);
    expect(text, "the command must run in this process").toMatch(/&\s*\$args\[0\]/);
  });

  it("is wired to a package script, so it is one command", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["env:local"]).toBeTruthy();
  });

  it("can be emptied again, so a broken cache is one command away", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["clean:local"]).toBeTruthy();
  });

  it("leaves the temp folder there after cleaning, so the configured shell still works", () => {
    // A shell that has TEMP pointed at target\tmp cannot create a temp file once that folder is gone.
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["clean:local"], "the folders must be made again").toMatch(/mkdirSync/);
  });
});
