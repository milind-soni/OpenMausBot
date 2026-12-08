// Writes server/data-format-released.json: the data formats the release being prepared writes and reads, which the
// next release's changes are held against (server/data-format.test.ts). prepare-release.yml runs it with the version
// bump, passing --published <path> with the last published release's formats so a bump past an unpublished reader is
// refused before a release PR is opened.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../", import.meta.url);
const FORMAT_SOURCE = new URL("server/data-format.ts", ROOT);
const FORMAT_DECLARATION = /export const DATA_FORMAT = \{ writes: (\d+), reads: (\d+) \} as const;/;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The numbers of `export const DATA_FORMAT = { writes: N, reads: M }` in server/data-format.ts. */
export function declaredDataFormat(source) {
  const match = FORMAT_DECLARATION.exec(source);
  if (!match) throw new Error("server/data-format.ts no longer declares DATA_FORMAT as { writes: N, reads: M }");
  return { writes: Number(match[1]), reads: Number(match[2]) };
}

/** The image labels the Cloud Admin reads to tell what a build reads and writes, a build of no release included. */
export function dataFormatLabels(source) {
  const { reads, writes } = declaredDataFormat(source);
  return [`org.openmausbot.data-format.reads=${reads}`, `org.openmausbot.data-format.writes=${writes}`];
}

/**
 * Why `current` may not follow `released` (the last published release's formats), or null.
 * Mirrors server/data-format.ts `dataFormatStepProblem` so prepare-release.yml runs without installing dependencies.
 */
export function dataFormatStepProblem(current, released) {
  if (current.reads < current.writes) return `reads (${current.reads}) is below writes (${current.writes}): a version reads what it writes`;
  if (current.writes < released.writes || current.reads < released.reads) {
    return `the data format went down from release ${released.version} (writes ${released.writes}, reads ${released.reads})`;
  }
  if (current.writes > released.reads) {
    return `writes is ${current.writes}, and release ${released.version} reads only up to ${released.reads}: rolling back to it would leave data it cannot read. `
      + `Raise reads to ${current.writes} now, with the code that reads the new format, and raise writes in the release after that one`;
  }
  if (current.reads > released.reads + 1) return `reads went from ${released.reads} to ${current.reads}: one format at a time`;
  return null;
}

/** Throws when the formats declared in `source` cannot legally follow the last published release. */
export function checkPublishedFormatStep(source, published) {
  if (!published) return;
  const problem = dataFormatStepProblem(declaredDataFormat(source), published);
  if (problem) throw new Error(`Refusing release bump against last published release ${published.version}: ${problem}`);
}

/**
 * Picks the highest semver published (non-draft, non-prerelease) stable tag `vX.Y.Z` from GitHub's releases API
 * payload. Returns null when none is found.
 */
export function latestPublishedTag(releases) {
  let best = null;
  let bestParts = null;
  for (const release of releases) {
    if (!release || release.draft || release.prerelease || typeof release.tag_name !== "string") continue;
    const match = STABLE_TAG.exec(release.tag_name);
    if (!match) continue;
    const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (
      !bestParts
      || parts[0] > bestParts[0]
      || (parts[0] === bestParts[0] && parts[1] > bestParts[1])
      || (parts[0] === bestParts[0] && parts[1] === bestParts[1] && parts[2] > bestParts[2])
    ) {
      best = release.tag_name;
      bestParts = parts;
    }
  }
  return best;
}

export function releasedRecord(version, source, published) {
  const payload = { version, ...declaredDataFormat(source) };
  if (published) {
    payload.published = { version: published.version, writes: published.writes, reads: published.reads };
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function enableLargeVaultWrites(source, previous, published) {
  const { writes, reads } = declaredDataFormat(source);
  if (writes !== 1 || reads !== 2 || previous.reads !== 2) return source;
  if (!published || published.version !== previous.version || published.reads !== 2 || published.writes !== previous.writes) return source;
  return source.replace(FORMAT_DECLARATION, "export const DATA_FORMAT = { writes: 2, reads: 2 } as const;");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--labels") {
    console.log(dataFormatLabels(readFileSync(FORMAT_SOURCE, "utf8")).join("\n"));
  } else if (args[0] === "--select-published") {
    const raw = readFileSync(0, "utf8");
    // `gh api --paginate` may emit concatenated JSON arrays across pages; merge them cleanly.
    const trimmed = raw.trim();
    const releases = trimmed.startsWith("[") ? JSON.parse(trimmed.replace(/\]\s*\[/g, ",")) : [];
    const tag = latestPublishedTag(releases);
    if (!tag) throw new Error("No published stable release tag (vX.Y.Z) found");
    console.log(tag);
  } else if (args[0] === "--format-json") {
    const [, version, sourcePath] = args;
    if (!version || !sourcePath) throw new Error("Usage: record-data-format.mjs --format-json <version> <data-format.ts>");
    console.log(releasedRecord(version.replace(/^v/, ""), readFileSync(sourcePath, "utf8")).trimEnd());
  } else {
    const publishedPath = args[0] === "--published" ? args[1] : args[0];
    if (args[0] === "--published" && !publishedPath) throw new Error("Missing path after --published");
    const { version } = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8"));
    const record = new URL("server/data-format-released.json", ROOT);
    const source = readFileSync(FORMAT_SOURCE, "utf8");
    const published = publishedPath ? JSON.parse(readFileSync(publishedPath, "utf8")) : undefined;
    const next = published
      ? enableLargeVaultWrites(source, JSON.parse(readFileSync(record, "utf8")), published)
      : source;
    checkPublishedFormatStep(next, published);
    if (next !== source) writeFileSync(FORMAT_SOURCE, next);
    writeFileSync(record, releasedRecord(version, next, published));
  }
}
