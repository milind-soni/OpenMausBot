export type DiffLineKind = "context" | "add" | "del" | "meta";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  context?: string;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  oldPath?: string;
  newPath?: string;
  hunks: ParsedDiffHunk[];
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim().replace(/^"(.*)"$/, "$1");
  if (trimmed === "/dev/null") return trimmed;
  return trimmed.replace(/^[ab]\//, "");
}

/** Parses unified diff text into files, hunks, and numbered lines without throwing on truncated input. */
export function parseUnifiedDiff(patch: string): ParsedDiffFile[] {
  if (!patch) return [];
  const rawLines = patch.replaceAll("\r\n", "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: ParsedDiffHunk | null = null;
  let oldCur = 0;
  let newCur = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const ensureFile = (): ParsedDiffFile => {
    if (!currentFile) {
      currentFile = { hunks: [] };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const line of rawLines) {
    const inHunkBody = currentHunk !== null && (oldRemaining > 0 || newRemaining > 0);

    if (!inHunkBody) {
      if (currentHunk && line.startsWith("\\")) {
        currentHunk.lines.push({
          kind: "meta",
          text: line,
          oldLine: null,
          newLine: null,
        });
        continue;
      }

      if (line.startsWith("diff --git ")) {
        currentFile = { hunks: [] };
        files.push(currentFile);
        currentHunk = null;
        continue;
      }

      if (line.startsWith("--- ")) {
        if (!currentFile || currentFile.hunks.length > 0 || currentFile.oldPath !== undefined) {
          currentFile = { hunks: [] };
          files.push(currentFile);
        }
        currentFile.oldPath = stripDiffPrefix(line.slice(4));
        currentHunk = null;
        continue;
      }

      if (line.startsWith("+++ ")) {
        const file = ensureFile();
        file.newPath = stripDiffPrefix(line.slice(4));
        currentHunk = null;
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const file = ensureFile();
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const context = hunkMatch[5]?.trim() || undefined;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        ...(context ? { context } : {}),
        lines: [],
      };
      file.hunks.push(currentHunk);
      oldCur = oldStart;
      newCur = newStart;
      oldRemaining = oldLines;
      newRemaining = newLines;
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        kind: "add",
        text: line.slice(1),
        oldLine: null,
        newLine: newCur++,
      });
      if (newRemaining > 0) newRemaining--;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        kind: "del",
        text: line.slice(1),
        oldLine: oldCur++,
        newLine: null,
      });
      if (oldRemaining > 0) oldRemaining--;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        kind: "context",
        text: line.slice(1),
        oldLine: oldCur++,
        newLine: newCur++,
      });
      if (oldRemaining > 0) oldRemaining--;
      if (newRemaining > 0) newRemaining--;
    } else if (line.startsWith("\\")) {
      currentHunk.lines.push({
        kind: "meta",
        text: line,
        oldLine: null,
        newLine: null,
      });
    } else if (line === "" && inHunkBody && oldRemaining > 0 && newRemaining > 0) {
      currentHunk.lines.push({
        kind: "context",
        text: "",
        oldLine: oldCur++,
        newLine: newCur++,
      });
      oldRemaining--;
      newRemaining--;
    }
  }

  return files.filter((file) => file.hunks.length > 0);
}
