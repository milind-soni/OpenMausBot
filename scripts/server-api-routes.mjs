// Lists the server's /api routes by reading its source, for scripts/testing/phone-route-coverage.test.ts. Routes are
// plain path checks inside handlers (server/routes/README.md), so there is no table to import: this reads every
// `/^\/api\/…/` pattern and every "/api/…" string in server/ and shared/ (the path a handler compares with, or the server
// calling one of its own routes) and turns each into a template, where `:` is a variable segment and a trailing `/*`
// means "and everything below". `node scripts/server-api-routes.mjs` prints them.
// shortcut: method-blind, so a new method on a path that already has a decision is not caught; upgrade if routes
// ever move to a declared table.
import { pathToFileURL } from "node:url";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const MAX_EXPANSIONS = 256;
const QUANTIFIER = /^(?:[?*+]|\{\d*,?\d*\})\??/;

/** Path templates for one route pattern's source, e.g. `^\/api\/bots\/([\w-]+)\/(?:a|b)$` -> two templates. */
export function templatesOfRegex(source) {
  const results = expand(source, 0, source.length);
  if (!results) return [];
  return [...new Set(results.map(({ text, ended }) => normalize(ended ? text : text + "*")))].filter(isApi);
}

/** A string or template literal naming a path; `${…}` is a variable segment. */
export function templateOfLiteral(text) {
  // A path that ends in a slash is a prefix: a startsWith guard, or the front of a concatenated path.
  const template = normalize(text.replace(/\$\{[^}]*\}/g, ":") + (text.endsWith("/") ? "*" : ""));
  return isApi(template) ? template : null;
}

// Comments write paths like /api/bots/<bot>; those, and a bare /api/${x}, are not routes.
const isApi = (template) => /^\/api\/[\w.-][\w.:/-]*\*?$/.test(template);

/** Any segment holding a variable part becomes `:`, so `p_:` and `::` read the same as `:`. */
function normalize(template) {
  const star = template.endsWith("*");
  let body = star ? template.slice(0, -1) : template;
  body = body.split("/").map((part) => (part.includes(":") || part.includes("*") ? ":" : part)).join("/");
  if (star) return body + "*";
  // `\/browser(?:\/.*)?$` also yields `browser/`, which is the same route as `browser`.
  return body.endsWith("/") ? body.slice(0, -1) : body;
}

/** Every literal path the regex between `start` and `end` can produce, or null when it is too wide to list. */
function expand(source, start, end) {
  let paths = [{ text: "", ended: false }];
  let i = start;
  const append = (options) => {
    const next = [];
    for (const path of paths) {
      if (path.ended) { next.push(path); continue; }
      for (const option of options) next.push({ text: path.text + option.text, ended: option.ended });
    }
    paths = next;
    return paths.length <= MAX_EXPANSIONS;
  };
  while (i < end) {
    const char = source[i];
    let atom;
    let atomEnd = i + 1;
    if (char === "^") { i += 1; continue; }
    if (char === "$") { atom = [{ text: "", ended: true }]; }
    else if (char === "|") {
      const rest = expand(source, i + 1, end);
      if (!rest) return null;
      return [...paths, ...rest];
    } else if (char === "\\") {
      const next = source[i + 1];
      atomEnd = i + 2;
      atom = [{ text: /[dwsWDSbB]/.test(next) ? ":" : next, ended: false }];
    } else if (char === "[") {
      atomEnd = closingBracket(source, i) + 1;
      atom = [{ text: ":", ended: false }];
    } else if (char === ".") {
      atom = [{ text: ":", ended: false }];
    } else if (char === "(") {
      const close = closingParen(source, i);
      atomEnd = close + 1;
      let inner = i + 1;
      if (source[inner] === "?") {
        // A lookaround matches no characters.
        if (/^\?<?[=!]/.test(source.slice(inner))) { i = atomEnd + (source.slice(atomEnd).match(QUANTIFIER)?.[0].length ?? 0); continue; }
        inner = source[inner + 1] === ":" ? inner + 2 : source.indexOf(">", inner) + 1;
      }
      atom = expand(source, inner, close);
      if (!atom) return null;
    } else {
      atom = [{ text: char, ended: false }];
    }
    const quantifier = source.slice(atomEnd).match(QUANTIFIER)?.[0] ?? "";
    const optional = quantifier.startsWith("?") || quantifier.startsWith("*") || /^\{0[,}]/.test(quantifier);
    if (optional) atom = [...atom, { text: "", ended: false }];
    if (!append(atom)) return null;
    i = atomEnd + quantifier.length;
  }
  return paths;
}

function closingBracket(source, open) {
  for (let i = open + 1; i < source.length; i += 1) {
    if (source[i] === "\\") { i += 1; continue; }
    if (source[i] === "]" && i > open + 1) return i;
  }
  return source.length - 1;
}

function closingParen(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") { i += 1; continue; }
    if (char === "[") { i = closingBracket(source, i); continue; }
    if (char === "(") depth += 1;
    if (char === ")" && --depth === 0) return i;
  }
  return source.length - 1;
}

/** Templates for every route-like /api path in one file's text. */
export function templatesOfSource(text) {
  const found = new Set();
  // A regex literal that starts at the path's root: /^\/api\/…/
  for (const match of text.matchAll(/\/\^(?:\(\?:)?\\\/api\\\//g)) {
    const body = regexBody(text, match.index + 1);
    if (body) for (const template of templatesOfRegex(body)) found.add(template);
  }
  // Any other /api string: the path a handler compares with, or the server calling one of its own routes.
  for (const match of text.matchAll(/(["'`])(\/api\/[^"'`\s?#]*)[^"'`\s]*\1/g)) {
    const template = templateOfLiteral(match[2]);
    if (template) found.add(template);
  }
  return found;
}

/** The source of the regex literal whose opening slash is just before `start`, or null if it never closes. */
function regexBody(text, start) {
  let inClass = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\n") return null;
    if (char === "\\") { i += 1; continue; }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return text.slice(start, i);
  }
  return null;
}

/** A `startsWith` guard in front of a handler's own routes adds nothing once those routes are listed. */
function dropCoveredPrefixes(templates) {
  return templates.filter((template) => {
    if (!template.endsWith("*")) return true;
    const prefix = template.slice(0, -1);
    return !templates.some((other) => other !== template && other.startsWith(prefix));
  });
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // testing/ holds fake third-party servers, whose /api paths are not ours.
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "testing" ? [] : sourceFiles(path);
    return entry.name.endsWith(".ts") && !/\.test\.ts$|\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Every /api route template the server under `root` handles, with the files that name it. */
export function serverApiRoutes(root) {
  const byTemplate = new Map();
  for (const file of ["server", "shared"].flatMap((dir) => sourceFiles(join(root, dir)))) {
    for (const template of templatesOfSource(readFileSync(file, "utf8"))) {
      const files = byTemplate.get(template) ?? [];
      files.push(relative(root, file));
      byTemplate.set(template, files);
    }
  }
  const kept = new Set(dropCoveredPrefixes([...byTemplate.keys()]));
  return new Map([...byTemplate].filter(([template]) => kept.has(template)).sort(([a], [b]) => a.localeCompare(b)));
}

/** `/api/bots/:/memory/team/*` as a pattern over the templates above. A `:` matches only a `:`, so
 * `/api/bots/:/computer/:` does not swallow `/api/bots/:/computer/join`. */
function entryPattern(entry) {
  const body = entry.replace(/\/\*$/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${body}${entry.endsWith("/*") ? "(?:/.*)?" : ""}$`);
}

/**
 * Sorts every route into open to phones, desktop-only or neither, and finds desktop-only entries that match no route or
 * a route phones can already reach. `isOpen` says whether the companion lets a paired phone call a template.
 */
export function phoneCoverage(routes, isOpen, desktopOnly) {
  const entries = Object.keys(desktopOnly).map((entry) => ({ entry, pattern: entryPattern(entry) }));
  const used = new Set();
  const counts = { open: 0, desktopOnly: 0 };
  const unclassified = [];
  const both = [];
  for (const [template, files] of routes) {
    const listed = entries.filter(({ pattern }) => pattern.test(template)).map(({ entry }) => entry);
    for (const entry of listed) used.add(entry);
    if (isOpen(template)) {
      counts.open += 1;
      for (const entry of listed) both.push(`${template} (listed as ${entry})`);
    } else if (listed.length > 0) counts.desktopOnly += 1;
    else unclassified.push({ template, files });
  }
  const stale = entries.map(({ entry }) => entry).filter((entry) => !used.has(entry));
  return { counts, unclassified, both, stale };
}

const LIST = "companion/desktop-only-routes.ts";
const ALLOWLIST = "companion/src/routes.ts";

/** What a contributor reads when the coverage test fails, or "" when it passes. */
export function coverageMessage({ unclassified, both, stale }) {
  const parts = [];
  if (unclassified.length > 0) {
    parts.push(
      `${unclassified.length} server route(s) are neither open to paired phones nor listed as desktop-only:`,
      ...unclassified.map(({ template, files }) => `  ${template}    (${files.join(", ")})`),
      "Decide for each whether a phone needs it:",
      `  - Yes: allow it in ${ALLOWLIST} ALLOWED, with the narrowest method and path, and build the phone half in`,
      "    SupaMaus/mausbot-mobile (or name it as a follow-up in this PR's Phones section).",
      `  - No, or not yet: add it to ${LIST} with a one-line reason, for example`,
      `      ${JSON.stringify(unclassified[0].template)}: NOT_YET,`,
      "`:` stands for a variable path segment; `/*` at the end covers the path and everything below it.",
    );
  }
  if (both.length > 0) {
    parts.push(`Phones can already call these, so remove them from ${LIST}:`, ...both.map((line) => `  ${line}`));
  }
  if (stale.length > 0) {
    parts.push(`No server route matches these entries any more; remove them from ${LIST}:`, ...stale.map((entry) => `  ${entry}`));
  }
  return parts.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [template, files] of serverApiRoutes(join(import.meta.dirname, ".."))) console.log(`${template}\t${files.join(" ")}`);
}
