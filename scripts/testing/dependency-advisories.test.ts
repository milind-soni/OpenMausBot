// The dependencies the app ships with must not carry a published advisory. A version listed here is one that does,
// and a PR that brings it back fails here; a PR that raises a version past it leaves the list alone.
//
// The list is checked against the lockfile, so it holds for every platform and for every transitive dependency the
// lockfile resolves. `pnpm audit --prod` is the source of the advisories; this test is the check that runs in the
// fast source-guards step, so a vulnerable version is caught before a runner is asked for.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);

/** A package and the versions of it that carry an advisory. A version not listed here is fine. */
const VULNERABLE: Record<string, string[]> = {
  // node-tar: symlink containment bypasses, PAX extended-header injection (a path overwrite that reaches an
  // npm postinstall on Windows), and quadratic-memory extraction. Patched in 8.0.0.
  tar: ["7.5.22", "7.5.23", "7.5.24"],
  // cross-spawn: command and argument injection on Windows when a batch file is spawned. Patched in 7.1.1.
  "cross-spawn": ["7.0.0", "7.0.1", "7.0.2", "7.0.3", "7.0.4", "7.0.5", "7.0.6", "7.1.0"],
  // DOMPurify: the SAFE_FOR_TEMPLATES bypass, where a sanitized string turns back into a live template expression
  // when it is reparsed. Patched in 3.5.0.
  dompurify: ["3.4.17"],
};

/** Every version of every package the lockfile resolves. */
function lockedVersions(): Map<string, Set<string>> {
  const text = readFileSync(new URL("pnpm-lock.yaml", ROOT), "utf8");
  const found = new Map<string, Set<string>>();
  // The lockfile writes a package as "<name>@<version>:" on its own line, in both the packages and the snapshots
  // sections. The name may be scoped ("@scope/name"), which keeps its own "@".
  for (const line of text.split(/\r?\n/)) {
    const match = /^ {2}'?((?:@[^/\s]+\/)?[^@\s']+)@(\d[^:']*)'?:\s*$/u.exec(line);
    if (!match) continue;
    const [, name, version] = match;
    if (!name || !version) continue;
    const versions = found.get(name) ?? new Set<string>();
    versions.add(version);
    found.set(name, versions);
  }
  return found;
}

describe("the dependencies the app ships with", () => {
  it("carry no published advisory", () => {
    const locked = lockedVersions();
    const problems: string[] = [];
    for (const [name, vulnerable] of Object.entries(VULNERABLE)) {
      const versions = locked.get(name);
      if (!versions) continue;
      for (const version of versions) {
        if (vulnerable.includes(version)) problems.push(`${name}@${version}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("keeps the advisory list honest: a listed version is one the lockfile could still resolve", () => {
    // A package that left the tree entirely makes its entry dead weight, so the list is trimmed with it.
    const locked = lockedVersions();
    for (const name of Object.keys(VULNERABLE)) {
      expect(locked.has(name), name).toBe(true);
    }
  });
});
