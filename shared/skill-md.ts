// SKILL.md reading for the server skill store, the package format and the
// renderer. Pure text, so the same rules validate a skill wherever it is read.

/** Spec rule: lowercase alphanumerics with single hyphens, 1-64 chars,
 * folder name must equal it. The regex IS the traversal gate — no dots, no
 * slashes, no way to name a skill "..". */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const DESCRIPTION_MAX = 1024;
export const SKILL_VERSION_MAX = 64;
/** One SKILL.md may be at most this large; the spec recommends <5k tokens. */
export const SKILL_FILE_MAX_BYTES = 256 * 1024;

export function isSkillName(name: string): boolean {
  return name.length >= 1 && name.length <= SKILL_NAME_MAX && SKILL_NAME.test(name);
}

export interface ParsedSkill {
  name: string;
  description: string;
  /** Optional version from `metadata.version` (Agent Skills spec) or top-level `version`. */
  version?: string;
  license?: string;
  compatibility?: string;
  /** Optional comma-separated frontmatter tags, normalized for browsing. */
  tags?: string[];
  /** Claude Code: the skill is only used when the person types `/name`, never offered to the model. */
  disableModelInvocation?: true;
  body: string;
}

/** Frontmatter booleans used by the Agent Skills / Claude Code convention (`true` / `yes` / `1`). */
export function isTruthyFrontmatterFlag(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "true" || value === "yes" || value === "1";
}

/** Browsing tags: lowercase slug-ish words, short enough for chip rows. */
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const SKILL_TAGS_MAX = 8;

export function parseSkillTags(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const tags = [...new Set(
    raw.split(",").map((tag) => tag.trim().toLowerCase()).filter((tag) => TAG_PATTERN.test(tag)),
  )].slice(0, SKILL_TAGS_MAX);
  return tags.length > 0 ? tags : undefined;
}

/** Unwraps a quoted YAML scalar (ignoring trailing `# comments` when enabled) or strips an inline YAML comment from a plain scalar. */
function unquoteScalar(raw: string, stripComments = true): string {
  const value = raw.trim();
  if (!value || (stripComments && value[0] === "#")) return "";
  if (value[0] === '"') {
    let out = "";
    for (let i = 1; i < value.length; i += 1) {
      const c = value[i]!;
      if (c === "\\" && i + 1 < value.length) {
        const next = value[i + 1]!;
        if (next === '"' || next === "\\" || next === "n" || next === "r") {
          out += next === "n" ? "\n" : next === "r" ? "\r" : next;
          i += 1;
          continue;
        }
      }
      if (c === '"') {
        const tail = value.slice(i + 1);
        if (tail === "" || (stripComments && /^[ \t]+#/.test(tail))) return out;
        return value;
      }
      out += c;
    }
    return value;
  }
  if (value[0] === "'") {
    let out = "";
    for (let i = 1; i < value.length; i += 1) {
      const c = value[i]!;
      if (c === "'") {
        if (value[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        const tail = value.slice(i + 1);
        if (tail === "" || (stripComments && /^[ \t]+#/.test(tail))) return out;
      }
      out += c;
    }
    return value;
  }
  if (!stripComments) return value;
  const comment = value.search(/[ \t]#/);
  return comment >= 0 ? value.slice(0, comment).trimEnd() : value;
}

/** One-line YAML scalar that parseSkillMd reads back unchanged: plain when unambiguous, else double-quoted. */
export function yamlFrontmatterValue(value: string): string {
  const plain =
    value.length > 0 &&
    value === value.trim() &&
    !/[\n\r]/.test(value) &&
    !value.includes('"') &&
    !/^["'&*!|>%@`]/.test(value) &&
    !/^[-?:](\s|$)/.test(value) &&
    !/^[[\]{}#,]/.test(value) &&
    !value.includes(": ") &&
    !value.endsWith(":") &&
    !/[ \t]#/.test(value) &&
    !/["']$/.test(value);
  return plain ? value : `"${value.replace(/(["\\\n])/g, (c) => (c === "\n" ? "\\n" : `\\${c}`)).replace(/\r/g, "\\r")}"`;
}

/** Minimal frontmatter reader for the required keys, shallow `metadata:`
 * entries, and YAML block scalars (`|`, `>`). Deliberately not a full YAML
 * engine: a parser that cannot evaluate anchors, aliases, merge keys, or
 * custom tags cannot be surprised by them. */
export function parseSkillMd(raw: string): ParsedSkill | { error: string } {
  const frontmatter = readSkillFrontmatter(raw);
  if (!frontmatter) return { error: "SKILL.md has no YAML frontmatter (--- block) at the top" };
  const { fields, metadata } = frontmatter;
  const name = fields.name ?? "";
  const description = (fields.description ?? "").trim();
  if (!isSkillName(name)) {
    return { error: `frontmatter name ${JSON.stringify(name)} is not a valid skill name (lowercase, hyphens, max ${SKILL_NAME_MAX})` };
  }
  if (!description || description.length > DESCRIPTION_MAX) {
    return { error: `frontmatter description is required and must be at most ${DESCRIPTION_MAX} characters` };
  }
  const rawVersion = metadata?.version?.trim() || fields.version?.trim() || "";
  const version =
    rawVersion && rawVersion.length <= SKILL_VERSION_MAX && !/[\r\n\0]/.test(rawVersion)
      ? rawVersion
      : undefined;
  return {
    name,
    description,
    ...(version ? { version } : {}),
    license: fields.license || undefined,
    compatibility: fields.compatibility || undefined,
    tags: parseSkillTags(fields.tags),
    ...(isTruthyFrontmatterFlag(fields["disable-model-invocation"]) ? { disableModelInvocation: true as const } : {}),
    body: frontmatter.body,
  };
}

export function disableModelInvocationFromSkillMd(text: string | null): true | undefined {
  if (!text) return undefined;
  const frontmatter = readSkillFrontmatter(text);
  return frontmatter && isTruthyFrontmatterFlag(frontmatter.fields["disable-model-invocation"]) ? true : undefined;
}

const BLOCK_SCALAR_HEADER = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:[ \t]+#.*)?[ \t]*$/;

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n += 1;
  return n;
}

function readBlockScalar(
  lines: readonly string[],
  startIndex: number,
  header: RegExpMatchArray,
  parentIndent = -1,
): { value: string; nextIndex: number } {
  const style = header[1] as "|" | ">";
  const chomp = (header[2] ?? header[5] ?? "") as "" | "-" | "+";
  const explicitIndent = header[3] ?? header[4];
  const baseIndent = parentIndent >= 0 ? parentIndent : 0;
  let indent: number | null = explicitIndent ? baseIndent + Number(explicitIndent) : null;

  const collected: string[] = [];
  let cursor = startIndex;
  while (cursor + 1 < lines.length) {
    const next = lines[cursor + 1]!;
    if (next.trim() === "") {
      collected.push(next);
      cursor += 1;
      continue;
    }
    const spaces = leadingSpaces(next);
    if (spaces <= parentIndent || spaces === 0) break;
    if (indent === null) indent = spaces;
    if (spaces < indent) break;
    collected.push(next);
    cursor += 1;
  }

  const blockIndent = indent ?? 0;
  const contentLines = collected.map(line => leadingSpaces(line) >= blockIndent ? line.slice(blockIndent) : "");
  let trailingBlanks = 0;
  while (contentLines.at(-1) === "") {
    contentLines.pop();
    trailingBlanks++;
  }
  if (!contentLines.length) return { value: chomp === "+" ? "\n".repeat(trailingBlanks) : "", nextIndex: cursor };

  let text: string;
  if (style === "|") {
    text = contentLines.join("\n");
  } else {
    let out = "";
    let blankRun = 0;
    let hasContent = false;
    let prevMoreIndented = false;
    for (const line of contentLines) {
      if (line === "") {
        blankRun += 1;
        continue;
      }
      const moreIndented = /^[ \t]/.test(line);
      if (!hasContent) {
        if (blankRun > 0) out += "\n".repeat(blankRun);
        out += line;
        hasContent = true;
      } else if (prevMoreIndented || moreIndented) {
        out += "\n".repeat(blankRun + 1) + line;
      } else if (blankRun > 0) {
        out += "\n".repeat(blankRun) + line;
      } else {
        out += ` ${line}`;
      }
      blankRun = 0;
      prevMoreIndented = moreIndented;
    }
    text = out;
  }

  if (chomp === "-") return { value: text, nextIndex: cursor };
  if (chomp === "+") return { value: `${text}${"\n".repeat(1 + trailingBlanks)}`, nextIndex: cursor };
  return { value: `${text}\n`, nextIndex: cursor };
}

const INDENTED_TEXT = /^[ \t]+\S/;
/** An indented line that starts a YAML list or mapping under its key, not the key's own text. */
const NESTED_COLLECTION = /^(?:[-?](?:\s|$)|[^"'].*?:(?:\s|$))/;

/** A plain or quoted scalar that may wrap onto indented lines: a line break folds to a space, blank lines to line breaks. */
function readFlowScalar(lines: readonly string[], startIndex: number, first: string): { value: string; nextIndex: number } {
  const oneLine = { value: unquoteScalar(first), nextIndex: startIndex };
  let text = first.trim();
  if (text.startsWith("#")) text = "";
  // A closing quote or an inline comment ends the scalar on its own line.
  if (text && oneLine.value !== text) return oneLine;

  let nextIndex = startIndex;
  let blankRun = 0;
  for (let cursor = startIndex + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor]!.trim();
    if (!line) {
      blankRun += 1;
      continue;
    }
    if (!INDENTED_TEXT.test(lines[cursor]!)) break;
    const quoted = /^["']/.test(text);
    if (!quoted && line.startsWith("#")) break;
    if (!text && NESTED_COLLECTION.test(line)) break;
    text += !text ? line : blankRun ? "\n".repeat(blankRun) + line : ` ${line}`;
    blankRun = 0;
    nextIndex = cursor;
    if (!quoted && /[ \t]#/.test(line)) break;
  }
  return nextIndex === startIndex ? oneLine : { value: unquoteScalar(text), nextIndex };
}

/** Top-level `key: value` fields (including wrapped scalars and YAML block scalars) plus shallow 1-level `metadata:` scalars; null without a frontmatter block. */
export function readSkillFrontmatter(raw: string): { fields: Record<string, string>; metadata?: Record<string, string>; body: string } | null {
  // A byte order mark (Notepad, PowerShell) would hide the opening ---.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const lines = match[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kv = lines[i]!.match(/^([A-Za-z][\w-]*):[ \t]*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rest = kv[2]!;

    if (key === "metadata" && (rest.trim() === "" || rest.trim().startsWith("#"))) {
      let childIndent: number | null = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        const trimmed = next.trim();
        if (trimmed === "" || trimmed.startsWith("#")) {
          i += 1;
          continue;
        }
        const spaces = leadingSpaces(next);
        if (spaces === 0) break;
        if (childIndent === null) childIndent = spaces;
        if (spaces === childIndent) {
          const sub = next.slice(spaces).match(/^([A-Za-z][\w.-]*):[ \t]*(.*)$/);
          if (sub) {
            const subRest = sub[2]!;
            const subBlock = subRest.match(BLOCK_SCALAR_HEADER);
            if (subBlock) {
              const parsed = readBlockScalar(lines, i + 1, subBlock, childIndent);
              metadata[sub[1]!.toLowerCase()] = parsed.value;
              i = parsed.nextIndex;
              continue;
            }
            const subVal = unquoteScalar(subRest);
            if (subVal !== "") metadata[sub[1]!.toLowerCase()] = subVal;
          }
        }
        i += 1;
      }
      continue;
    }

    // Keep `name` and `disable-model-invocation` strictly single-line without inline `#` stripping
    // so older binaries reading an approved SKILL.md agree on identity and model-invocation gating.
    const strictScalar = key === "name" || key === "disable-model-invocation";
    const blockHeader = !strictScalar ? rest.match(BLOCK_SCALAR_HEADER) : null;
    if (blockHeader) {
      const parsed = readBlockScalar(lines, i, blockHeader);
      fields[key] = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (strictScalar) {
      fields[key] = unquoteScalar(rest, false);
      continue;
    }
    const parsed = readFlowScalar(lines, i, rest);
    fields[key] = parsed.value;
    i = parsed.nextIndex;
  }
  return { fields, metadata, body: match[2] ?? "" };
}

/** Opening line, fields and closing --- of a SKILL.md's frontmatter, for code that renames a skill. The block ends
 * where readSkillFrontmatter ends it, whatever follows the --- on that line, and may sit behind a byte order mark. */
export const SKILL_FRONTMATTER = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---)/;

/** Every frontmatter line readSkillFrontmatter takes the name from: it keeps the last, so a rename changes them all. */
export const SKILL_NAME_LINES = /^(name[ \t]*:[ \t]*)[^\r\n]*/gim;

/** Replaces top-level `name:` in YAML frontmatter using the same block-scalar and `metadata:` boundaries as `readSkillFrontmatter`. */
export function replaceSkillFrontmatterName(raw: string, nextName: string): string | null {
  const match = SKILL_FRONTMATTER.exec(raw);
  if (!match) return null;
  const eol = match[1]!.endsWith("\r\n") ? "\r\n" : "\n";
  const lines = match[2]!.split(/\r?\n/);
  let replaced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const kv = lines[i]!.match(/^([A-Za-z][\w-]*):([ \t]*)(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rest = kv[3]!;
    if (key === "metadata" && (rest.trim() === "" || rest.trim().startsWith("#"))) {
      let childIndent: number | null = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        const trimmed = next.trim();
        if (trimmed === "" || trimmed.startsWith("#")) {
          i += 1;
          continue;
        }
        const spaces = leadingSpaces(next);
        if (spaces === 0) break;
        if (childIndent === null) childIndent = spaces;
        if (spaces === childIndent) {
          const sub = next.slice(spaces).match(/^([A-Za-z][\w.-]*):[ \t]*(.*)$/);
          const subBlock = sub ? sub[2]!.match(BLOCK_SCALAR_HEADER) : null;
          if (subBlock) {
            i = readBlockScalar(lines, i + 1, subBlock, childIndent).nextIndex;
            continue;
          }
        }
        i += 1;
      }
      continue;
    }
    const strictScalar = key === "name" || key === "disable-model-invocation";
    const blockHeader = !strictScalar ? rest.match(BLOCK_SCALAR_HEADER) : null;
    if (blockHeader) {
      i = readBlockScalar(lines, i, blockHeader).nextIndex;
      continue;
    }
    if (key === "name") {
      if (BLOCK_SCALAR_HEADER.test(rest)) return null;
      lines[i] = `${kv[1]}:${kv[2] || " "}${nextName}`;
      replaced = true;
    }
  }
  if (!replaced) return null;
  return `${match[1]}${lines.join(eol)}${match[3]}${raw.slice(match[0].length)}`;
}

/** Wire-stable ids for `scanSkillText` findings; UI maps them through i18n. */
export type SkillScanWarningCode = "base64-blob" | "curl-pipe-sh" | "invisible-unicode";

const SKILL_SCAN_WARNING_CODES: readonly SkillScanWarningCode[] = [
  "base64-blob",
  "curl-pipe-sh",
  "invisible-unicode",
];

export function isSkillScanWarningCode(value: string): value is SkillScanWarningCode {
  return (SKILL_SCAN_WARNING_CODES as readonly string[]).includes(value);
}

/** Static red flags before a human review. Presence is a warning shown in
 * the review screen, never a silent rejection — the reviewer decides. These
 * are the three patterns the public registry audits actually caught. */
export function scanSkillText(raw: string): SkillScanWarningCode[] {
  const warnings: SkillScanWarningCode[] = [];
  // base64 is usually wrapped at 64 or 76 columns, so a blob can be split across lines
  const blob = /[A-Za-z0-9+/]{120,}={0,2}|[A-Za-z0-9+/]{60,}={0,2}(?:\r?\n[A-Za-z0-9+/]{1,}={0,2}(?=\r?\n|$))+/;
  if (blob.test(raw)) warnings.push("base64-blob");
  if (/\b(curl|wget)\b[^\n]{0,200}\|\s*(ba|z|da)?sh\b/.test(raw)) warnings.push("curl-pipe-sh");
  // zero-width and bidi-control characters hide text from the reviewer while
  // the model still reads it — the invisible-instruction trick
  if (/[​-‏‪-‮⁠-⁤﻿]/.test(raw)) warnings.push("invisible-unicode");
  return warnings;
}

/** Skill listings store warnings as `code` or `relative/path:code` for the renderer to localize. */
export function formatSkillScanWarning(code: SkillScanWarningCode, path?: string): string {
  return path ? `${path}:${code}` : code;
}

export function scanSkillTextWarnings(raw: string, path?: string): string[] {
  return scanSkillText(raw).map((code) => formatSkillScanWarning(code, path));
}

export type ParsedSkillScanWarning =
  | { code: SkillScanWarningCode; path?: string }
  | { legacy: string };

/** Parses a stored warning; English sentences from older builds pass through as `legacy`. */
export function parseSkillScanWarning(stored: string): ParsedSkillScanWarning {
  const colon = stored.lastIndexOf(":");
  if (colon > 0) {
    const path = stored.slice(0, colon);
    const code = stored.slice(colon + 1);
    if (isSkillScanWarningCode(code)) return { path, code };
  }
  if (isSkillScanWarningCode(stored)) return { code: stored };
  return { legacy: stored };
}

const SKILL_SCAN_WARNING_EN: Record<SkillScanWarningCode, string> = {
  "base64-blob": "contains a long base64-looking blob — a common wrapper for hidden instructions or payloads",
  "curl-pipe-sh": "pipes a download straight into a shell (curl|sh) — never enable without understanding why",
  "invisible-unicode": "contains invisible Unicode characters (zero-width or bidi controls) — text you cannot see",
};

export function parseLegacySkillScanWarning(stored: string): { code: SkillScanWarningCode; path?: string } | null {
  for (const [code, text] of Object.entries(SKILL_SCAN_WARNING_EN) as Array<[SkillScanWarningCode, string]>) {
    if (stored === text) return { code };
    const suffix = `: ${text}`;
    if (stored.endsWith(suffix)) {
      const path = stored.slice(0, -suffix.length);
      if (path) return { code, path };
    }
  }
  return null;
}

/** English phrasing for model-facing tool results and logs; UI should use i18n instead. */
export function describeSkillScanWarning(stored: string): string {
  const parsed = parseSkillScanWarning(stored);
  if ("legacy" in parsed) return parsed.legacy;
  const text = SKILL_SCAN_WARNING_EN[parsed.code];
  return parsed.path ? `${parsed.path}: ${text}` : text;
}

export function describeSkillScanWarnings(stored: readonly string[]): string {
  if (!stored.length) return "";
  return `\n\nScan warnings:\n- ${stored.map(describeSkillScanWarning).join("\n- ")}`;
}
