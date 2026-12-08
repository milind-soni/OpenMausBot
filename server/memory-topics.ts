// A memory/<topic>.md may begin with YAML frontmatter: `title`, `description`, `aliases`.
import { closeSync, openSync, readSync } from "node:fs";

import { hasCjk } from "./cjk-search.ts";

const HEAD_BYTES = 2_048;
export const TOPIC_INDEX_MAX_TOPICS = 40;
export const TOPIC_INDEX_MAX_CHARS = 2_000;

export interface TopicHeader {
  title?: string;
  description?: string;
  aliases: string[];
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      // Hand-written YAML frontmatter may contain unescaped backslashes or quotes.
    }
    return v.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'").trim();
  return v;
}

export function parseTopicHeader(text: string): TopicHeader {
  const header: TopicHeader = { aliases: [] };
  const lead = /^(?:\s*\r?\n|#{1,6}[ \t]+[^\r\n]*\r?\n)*/.exec(text)?.[0] ?? "";
  const heading = /^#{1,6}[ \t]+([^\r\n]+)/m.exec(lead)?.[1]?.trim();
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.slice(lead.length));
  if (!m) {
    if (heading) header.title = heading.slice(0, 160);
    return header;
  }
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const field = /^(title|description|aliases|tags)\s*:\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    const [, key, value] = field;
    if (key === "title" || key === "description") {
      const parsed = value.trim() ? unquote(value).slice(0, 160) : "";
      if (parsed) header[key] = parsed;
      else delete header[key];
      continue;
    }
    const items: string[] = [];
    if (value.trim().startsWith("[")) {
      items.push(...value.trim().replace(/^\[|\]$/g, "").split(","));
    } else if (value.trim()) {
      items.push(...value.split(","));
    } else {
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(lines[(i += 1)].replace(/^\s*-\s+/, ""));
    }
    for (const item of items.map(unquote).filter(Boolean)) {
      if (!header.aliases.includes(item)) header.aliases.push(item.slice(0, 40));
    }
  }
  header.aliases = header.aliases.slice(0, 12);
  if (!header.title && heading) header.title = heading.slice(0, 160);
  return header;
}

export function topicWords(name: string, header: TopicHeader): string[] {
  const text = [name.replace(/\.md$/i, "").replace(/[-_.]+/g, " "), header.title ?? "", header.description ?? "", ...header.aliases].join(" ");
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= (hasCjk(word) ? 2 : 3)))];
}

export function topicBody(text: string): string {
  const lead = /^(?:\s*\r?\n|#{1,6}[ \t]+[^\r\n]*\r?\n)*/.exec(text)?.[0] ?? "";
  const rest = text.slice(lead.length).replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  return rest.trim();
}

export function readTopicHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function renderTopicIndex(topics: ReadonlyArray<{ name: string; header: TopicHeader }>): string {
  if (!topics.length) return "";
  const ordered = [...topics].sort((a, b) => Number(a.name === "archive.md") - Number(b.name === "archive.md") || a.name.localeCompare(b.name));
  const lines: string[] = [];
  let length = 0;
  let omitted = 0;
  for (const { name, header } of ordered) {
    if (lines.length >= TOPIC_INDEX_MAX_TOPICS) {
      omitted += 1;
      continue;
    }
    const about = name === "archive.md"
      ? "older notes moved out of MEMORY.md, kept for the record"
      : [header.title, header.description].filter(Boolean).join(" — ");
    const also = header.aliases.length ? ` (also: ${header.aliases.join(", ")})` : "";
    const line = `- memory/${name}${about ? ` — ${about}` : ""}${also}`.replace(/\s+/g, " ");
    if (length + line.length + 1 > TOPIC_INDEX_MAX_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    length += line.length + 1;
  }
  if (omitted) lines.push(`- …and ${omitted} more in memory/`);
  return lines.join("\n");
}

const LEAD = /^(?:\s*\r?\n|#{1,6}[ \t]+[^\r\n]*\r?\n)*/;
const HEADER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function aliasList(aliases: readonly string[]): string {
  return `[${aliases.join(", ")}]`;
}

const PLAIN_YAML_VALUE = /^[^\s:#[\]{},&*!|>'"%@`?\\-][^\n\r:#[\]{}\\]*[^\s:#[\]{}\\]$|^[^\s:#[\]{},&*!|>'"%@`?\\-]$/;
function yamlScalar(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  if (PLAIN_YAML_VALUE.test(clean)) return clean;
  return JSON.stringify(clean);
}

export function mergeTopicText(existing: string | null, input: { title: string; description?: string; aliases: readonly string[]; lines: readonly string[] }): string {
  const lines = input.lines.join("\n");
  const title = input.title.replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  const description = input.description?.replace(/[\r\n]+/g, " ").trim().slice(0, 160) || undefined;
  if (existing === null || !existing.trim()) {
    const aliases = [...new Set(input.aliases)].slice(0, 12);
    return `---\ntitle: ${yamlScalar(title)}\n${description ? `description: ${yamlScalar(description)}\n` : ""}${aliases.length ? `aliases: ${aliasList(aliases)}\n` : ""}---\n\n${lines}\n`;
  }
  const lead = LEAD.exec(existing)?.[0] ?? "";
  const rest = existing.slice(lead.length);
  const block = HEADER_BLOCK.exec(rest);
  let text: string;
  if (!block) {
    const aliases = [...new Set(input.aliases)].slice(0, 12);
    const knownTitle = parseTopicHeader(existing).title ?? title;
    text = `---\ntitle: ${yamlScalar(knownTitle)}\n${description ? `description: ${yamlScalar(description)}\n` : ""}${aliases.length ? `aliases: ${aliasList(aliases)}\n` : ""}---\n\n${existing}`;
  } else {
    const header = parseTopicHeader(existing);
    const known = header.aliases;
    const lower = new Set(known.map((alias) => alias.toLowerCase()));
    const added = input.aliases.filter((alias) => !lower.has(alias.toLowerCase()));
    const addTitle = !header.title && Boolean(title);
    const addDescription = !header.description && Boolean(description);
    if (!added.length && !addTitle && !addDescription) text = existing;
    else {
      const body = block[1].split(/\r?\n/);
      if (addTitle) {
        const titleAt = body.findIndex((line) => /^title\s*:/.test(line));
        if (titleAt >= 0) body[titleAt] = `title: ${yamlScalar(title)}`;
        else body.unshift(`title: ${yamlScalar(title)}`);
      }
      if (addDescription && description) {
        const descAt = body.findIndex((line) => /^description\s*:/.test(line));
        if (descAt >= 0) {
          body[descAt] = `description: ${yamlScalar(description)}`;
        } else {
          const titleAt = body.findIndex((line) => /^title\s*:/.test(line));
          body.splice(titleAt >= 0 ? titleAt + 1 : body.length, 0, `description: ${yamlScalar(description)}`);
        }
      }
      if (added.length) {
        const merged = [...known, ...added].slice(0, 12);
        const at = body.findIndex((line) => /^aliases\s*:/.test(line));
        if (at === -1) body.push(`aliases: ${aliasList(merged)}`);
        else {
          let end = at + 1;
          while (end < body.length && /^\s*-\s+/.test(body[end]!)) end += 1;
          body.splice(at, end - at, `aliases: ${aliasList(merged)}`);
        }
      }
      text = `${lead}---\n${body.join("\n")}\n---\n${rest.slice(block[0].length)}`;
    }
  }
  return `${text}${text.endsWith("\n") ? "" : "\n"}${lines}\n`;
}
