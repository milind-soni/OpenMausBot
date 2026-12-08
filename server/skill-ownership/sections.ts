import { createHash } from "node:crypto";

export const TOP_SECTION = "(top)";
export const REVISION_CHARS = 12;

export interface SkillSection {
  title: string;
  text: string;
}

const withoutFrontmatter = (skillMd: string) => skillMd.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");

/** A SKILL.md split at its `## ` headings; text before the first heading is the top section. */
export function skillSections(skillMd: string): SkillSection[] {
  const sections: SkillSection[] = [];
  let title = TOP_SECTION;
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n").trim();
    if (text || title !== TOP_SECTION) sections.push({ title, text });
  };
  for (const line of withoutFrontmatter(skillMd).split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      title = heading[1]!;
      lines = [];
    } else lines.push(line);
  }
  flush();
  return sections;
}

export const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function sectionText(skillMd: string, title: string): string | null {
  return skillSections(skillMd).find((section) => sameTitle(section.title, title))?.text ?? null;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function sectionHash(skillMd: string, title: string): string {
  return hashText(sectionText(skillMd, title) ?? "").slice(0, REVISION_CHARS);
}

export const revisionOf = (sha256: string) => sha256.slice(0, REVISION_CHARS);
