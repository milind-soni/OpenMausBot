import { describe, expect, it } from "vitest";

import {
  disableModelInvocationFromSkillMd,
  parseSkillMd,
  readSkillFrontmatter,
  replaceSkillFrontmatterName,
  yamlFrontmatterValue,
} from "./skill-md.ts";

describe("shared/skill-md YAML frontmatter parsing", () => {
  it("parses folded block scalars (>, >-, >+) without storing the indicator literally", () => {
    const raw = [
      "---",
      "name: sql-audit",
      "description: >-",
      "  Use when auditing SQL migrations",
      "  and verifying index safety.",
      "",
      "  Includes rollback checks.",
      "---",
      "",
      "# SQL Audit",
    ].join("\n");

    const parsed = parseSkillMd(raw);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.description).toBe("Use when auditing SQL migrations and verifying index safety.\nIncludes rollback checks.");
    expect(parsed.body).toContain("# SQL Audit");
  });

  it("parses literal block scalars (|, |-, |+) and preserves line breaks and chomping", () => {
    const clipped = [
      "---",
      "name: release-notes",
      "description: |",
      "  Line one.",
      "  Line two.",
      "---",
      "Body",
    ].join("\n");
    const fm = readSkillFrontmatter(clipped);
    expect(fm?.fields.description).toBe("Line one.\nLine two.\n");
    const parsed = parseSkillMd(clipped);
    expect("error" in parsed).toBe(false);
    if (!("error" in parsed)) expect(parsed.description).toBe("Line one.\nLine two.");

    const kept = [
      "---",
      "name: keep-newlines",
      "description: |+",
      "  First line.",
      "",
      "---",
      "Body",
    ].join("\n");
    expect(readSkillFrontmatter(kept)?.fields.description).toBe("First line.\n\n");

    const stripped = [
      "---",
      "name: strip-newlines",
      "description: |-",
      "  Exact line.",
      "",
      "---",
      "Body",
    ].join("\n");
    expect(readSkillFrontmatter(stripped)?.fields.description).toBe("Exact line.");
  });

  it("supports explicit indentation indicators, inline comments on block headers, and more-indented lines", () => {
    const raw = [
      "---",
      "name: custom-indent",
      "description: >-2 # folded with explicit indent",
      "  Intro line",
      "  continues here.",
      "    - item one",
      "    - item two",
      "---",
      "Body",
    ].join("\n");

    const parsed = parseSkillMd(raw);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.description).toBe("Intro line continues here.\n  - item one\n  - item two");
  });

  describe("descriptions wrapped without a block scalar", () => {
    const descriptionOf = (...lines: string[]) => {
      const parsed = parseSkillMd(["---", "name: pdf-forms", ...lines, "license: MIT", "---", "# PDF"].join("\n"));
      if ("error" in parsed) throw new Error(parsed.error);
      expect(parsed.license).toBe("MIT");
      return parsed.description;
    };
    const whole = "Use when the user wants a PDF form filled in.";

    it.each([
      ["plain", ["description: Use when the user wants", "  a PDF form filled in."]],
      ["plain, starting on the next line", ["description:", "  Use when the user wants", "  a PDF form filled in."]],
      ["double-quoted", ['description: "Use when the user wants', '  a PDF form filled in."']],
      ["single-quoted", ["description: 'Use when the user wants", "  a PDF form filled in.'"]],
      ["double-quoted, starting on the next line", ["description:", '  "Use when the user wants', '  a PDF form filled in."']],
      ["plain, with a comment after it", ["description: Use when the user wants", "  a PDF form filled in. # wrapped by a formatter", "  # a note"]],
    ])("reads the whole text: %s", (_style, lines) => {
      expect(descriptionOf(...lines)).toBe(whole);
    });

    it("reads a blank line as a line break, and keeps a colon or a quoted # in the text", () => {
      expect(descriptionOf("description: Fills in forms.", "", "  Triggers: PDF, form")).toBe("Fills in forms.\nTriggers: PDF, form");
      expect(descriptionOf('description: "Fills in', '  form #12"')).toBe("Fills in form #12");
    });

    it("ends the text at its closing quote or comment", () => {
      expect(descriptionOf('description: "Fills in forms."', "  # a note")).toBe("Fills in forms.");
      expect(descriptionOf("description: Fills in forms. # a note", "  # another")).toBe("Fills in forms.");
    });

    it("does not read a nested list or mapping as text", () => {
      const fields = readSkillFrontmatter("---\nname: pdf-forms\nallowed-tools:\n  - Read\n  - Write\nhooks:\n  Stop: run\ndescription: Fills in forms.\n---\n")?.fields;
      expect(fields).toEqual({ name: "pdf-forms", "allowed-tools": "", hooks: "", description: "Fills in forms." });
    });
  });

  it("rejects block scalar indicators with no indented body instead of accepting '>' or '|'", () => {
    for (const indicator of [">", ">-", ">+", "|", "|-", "|+"]) {
      const raw = [
        "---",
        "name: empty-block",
        `description: ${indicator}`,
        "license: MIT",
        "---",
        "Body",
      ].join("\n");
      const parsed = parseSkillMd(raw);
      expect("error" in parsed).toBe(true);
    }
  });

  it("extracts metadata.version and falls back to top-level version", () => {
    const withMetadata = [
      "---",
      "name: versioned-skill",
      "description: Checks migrations.",
      "metadata:",
      '  version: "1.7.2"',
      "  author: example",
      "---",
      "Body",
    ].join("\n");
    const parsedMeta = parseSkillMd(withMetadata);
    expect("error" in parsedMeta).toBe(false);
    if ("error" in parsedMeta) return;
    expect(parsedMeta.version).toBe("1.7.2");

    const withTopLevel = [
      "---",
      "name: top-version",
      "description: Checks deployments.",
      "version: 2.0.0-rc.1",
      "---",
      "Body",
    ].join("\n");
    const parsedTop = parseSkillMd(withTopLevel);
    expect("error" in parsedTop).toBe(false);
    if ("error" in parsedTop) return;
    expect(parsedTop.version).toBe("2.0.0-rc.1");

    const withBoth = [
      "---",
      "name: both-versions",
      "description: Prefers metadata.version.",
      "version: 0.9.0",
      "metadata:",
      "  version: 1.0.0",
      "---",
      "Body",
    ].join("\n");
    const parsedBoth = parseSkillMd(withBoth);
    expect("error" in parsedBoth).toBe(false);
    if ("error" in parsedBoth) return;
    expect(parsedBoth.version).toBe("1.0.0");
  });

  it("handles UTF-8 BOM, CRLF line endings, yamlFrontmatterValue round-trip, and treats YAML anchors/tags as literal text", () => {
    const raw = "\uFEFF---\r\nname: windows-skill\r\ndescription: >\r\n  Handles CRLF\r\n  and &anchor *alias !!js/function safely.\r\nmetadata:\r\n  version: '3.1.0'\r\n---\r\nBody\r\n";
    const parsed = parseSkillMd(raw);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.description).toBe("Handles CRLF and &anchor *alias !!js/function safely.");
    expect(parsed.version).toBe("3.1.0");

    const tricky = 'Has "quotes", #hash, : colon\nand newline';
    const roundTripped = parseSkillMd(`---\nname: round-trip\ndescription: ${yamlFrontmatterValue(tricky)}\n---\nBody\n`);
    expect("error" in roundTripped).toBe(false);
    if (!("error" in roundTripped)) expect(roundTripped.description).toBe(tricky);
  });

  it("round-trips a description containing a carriage return", () => {
    const description = "First\rSecond";
    const raw = `---\nname: round-trip\ndescription: ${yamlFrontmatterValue(description)}\n---\n`;
    expect(parseSkillMd(raw)).toMatchObject({ description });
  });

  it("handles trailing spaces/tabs after block scalar headers, nested block scalars in metadata, and YAML comments", () => {
    const trailingSpace = [
      "---",
      "name: trailing-ws",
      "description: >-  ",
      "  Folded line after trailing spaces.",
      "---",
      "Body",
    ].join("\n");
    expect(parseSkillMd(trailingSpace)).toMatchObject({
      name: "trailing-ws",
      description: "Folded line after trailing spaces.",
    });

    const trailingTab = "---\nname: trailing-tab\ndescription: |\t\n  Literal line.\n---\nBody\n";
    expect(parseSkillMd(trailingTab)).toMatchObject({
      name: "trailing-tab",
      description: "Literal line.",
    });

    const emptyNestedBlock = [
      "---",
      "name: meta-empty-block",
      "description: Keeps sibling version after empty metadata block.",
      "metadata:",
      "  notes: >",
      '  version: "1.4.2"',
      "---",
      "Body",
    ].join("\n");
    const parsedEmptyMeta = parseSkillMd(emptyNestedBlock);
    expect(parsedEmptyMeta).toMatchObject({ name: "meta-empty-block", version: "1.4.2" });

    const explicitNestedBlock = [
      "---",
      "name: meta-explicit-indent",
      "description: Keeps sibling version after indented metadata block.",
      "metadata:",
      "  notes: |2",
      "    indented note",
      '  version: "1.4.2"',
      "---",
      "Body",
    ].join("\n");
    const fmExplicit = readSkillFrontmatter(explicitNestedBlock);
    expect(fmExplicit?.metadata).toMatchObject({ notes: "indented note\n", version: "1.4.2" });
    expect(parseSkillMd(explicitNestedBlock)).toMatchObject({ version: "1.4.2" });

    const commentsEverywhere = [
      "---",
      "name: commented-meta",
      "description: Handles comments inside metadata and inline.",
      "metadata:",
      "    # indented comment before first key",
      "# column-zero comment inside metadata",
      '  version: "2.3.4" # semver comment',
      "  empty: # todo",
      "---",
      "Body",
    ].join("\n");
    expect(parseSkillMd(commentsEverywhere)).toMatchObject({ name: "commented-meta", version: "2.3.4" });
    expect(readSkillFrontmatter(commentsEverywhere)?.metadata?.empty).toBeUndefined();

    const plainInlineComment = "---\nname: inline-plain\ndescription: Checks C# and https://example.com/#top # trailing comment\nversion: 1.5.0 # release\n---\nBody\n";
    expect(parseSkillMd(plainInlineComment)).toMatchObject({
      description: "Checks C# and https://example.com/#top",
      version: "1.5.0",
    });

    const singleQuotedComment = "---\nname: single-comment\ndescription: 'keep # hash inside' # trailing comment\nmetadata:\n  version: '4.0.0' # single-quoted\n---\nBody\n";
    expect(parseSkillMd(singleQuotedComment)).toMatchObject({
      description: "keep # hash inside",
      version: "4.0.0",
    });

    const singleQuotedApostropheComment = [
      "---",
      "name: single-apostrophe-comment",
      "description: 'don''t break' # it's a comment with 'quotes'",
      "metadata:",
      "  version: '4.1.0' # don't change'",
      "---",
      "Body",
    ].join("\n");
    expect(parseSkillMd(singleQuotedApostropheComment)).toMatchObject({
      description: "don't break",
      version: "4.1.0",
    });

    const lenientApostropheComment = "---\nname: lenient-apostrophe\ndescription: 'aren't broken' # it's fine'\n---\nBody\n";
    expect(parseSkillMd(lenientApostropheComment)).toMatchObject({
      description: "aren't broken",
    });
  });

  it("keeps yamlFrontmatterValue consistent with tab-# comments, rejects block-scalar names, rewrites top-level name safely, and preserves disable-model-invocation", () => {
    const tabHash = "Search\t#issues";
    const encoded = yamlFrontmatterValue(tabHash);
    expect(encoded.startsWith('"')).toBe(true);
    expect(parseSkillMd(`---\nname: tab-hash\ndescription: ${encoded}\n---\nBody\n`)).toMatchObject({
      name: "tab-hash",
      description: tabHash,
    });

    const blockName = "---\nname: |-\n  block-name\ndescription: Valid desc\n---\nBody\n";
    expect("error" in parseSkillMd(blockName)).toBe(true);

    const trickyRename = [
      "---",
      "description: |",
      "  Example frontmatter:",
      "  name: fake-nested",
      "metadata:",
      "  name: meta-name",
      "  version: '1.0.0'",
      "name: real-name",
      "---",
      "# real-name",
    ].join("\n");
    const rewritten = replaceSkillFrontmatterName(trickyRename, "renamed-skill");
    expect(rewritten).not.toBeNull();
    expect(parseSkillMd(rewritten!)).toMatchObject({
      name: "renamed-skill",
      description: "Example frontmatter:\nname: fake-nested",
      version: "1.0.0",
    });

    const oversizedManualOnly = [
      "---",
      "name: manual-only",
      "description: >-",
      `  ${"a".repeat(1200)}`,
      "disable-model-invocation: true",
      "---",
      "Body",
    ].join("\n");
    expect("error" in parseSkillMd(oversizedManualOnly)).toBe(true);
    expect(disableModelInvocationFromSkillMd(oversizedManualOnly)).toBe(true);
  });

  it("avoids quadratic comment scanning, rejects block-scalar name rewrites, keeps name/disable-model-invocation strict, and handles literal whitespace lines", () => {
    const start = performance.now();
    const longSpaces = `---\nname: perf-check\ndescription: a${" ".repeat(100_000)}b\n---\nBody\n`;
    expect("error" in parseSkillMd(longSpaces)).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);

    const blockName = "---\nname: |-\n  other-name\ndescription: Valid desc\n---\nBody\n";
    expect(replaceSkillFrontmatterName(blockName, "renamed-skill")).toBeNull();

    const commentedName = "---\nname: strict-name # comment\ndescription: Valid desc\n---\nBody\n";
    expect("error" in parseSkillMd(commentedName)).toBe(true);

    const blockManualFlag = "---\nname: flag-block\ndescription: Valid desc\ndisable-model-invocation: |-\n  true\n---\nBody\n";
    expect(disableModelInvocationFromSkillMd(blockManualFlag)).toBeUndefined();
    expect(parseSkillMd(blockManualFlag)).not.toHaveProperty("disableModelInvocation");

    const commentedManualFlag = "---\nname: flag-comment\ndescription: Valid desc\ndisable-model-invocation: true # comment\n---\nBody\n";
    expect(disableModelInvocationFromSkillMd(commentedManualFlag)).toBeUndefined();

    const quotedManualFlag = '---\nname: flag-quoted\ndescription: Valid desc\ndisable-model-invocation: "true"\n---\nBody\n';
    expect(disableModelInvocationFromSkillMd(quotedManualFlag)).toBe(true);

    const literalWhitespace = "---\nname: lit-ws\ndescription: |-\n  first\n  \t\n\t\t\t\n  second\n---\nBody\n";
    expect(readSkillFrontmatter(literalWhitespace)?.fields.description).toBe("first\n\t\n\nsecond");
  });
});

it("falls back to the top-level version and preserves spaces after block indentation", () => {
  const raw = ["---", "name: demo", "description: hello", "version: 2.1", "metadata:", "  version: '  '", "compatibility: |-", "  first", "    ", "", "---", ""].join("\n");
  expect(parseSkillMd(raw)).toMatchObject({ version: "2.1", compatibility: "first\n  " });
});
