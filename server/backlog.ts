import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  compareBacklogTasks,
  extractBacklogDescription,
  isBacklogStatus,
  normalizeBacklogPriority,
  normalizeBacklogStatus,
  type BacklogStatus,
  type BacklogTask,
  type BacklogTaskListResponse,
} from "../shared/backlog.ts";
import { writeFileAtomic } from "./atomic.ts";

const WINDOWS_DEFAULT_TASKS_DIR = "C:\\Users\\frank\\Documents\\frank\\Projects\\backlog\\tasks";
const FRONTMATTER_RE = /^---(\r?\n)([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/;

export function defaultBacklogTasksDir(): string {
  const configured = process.env.OMB_BACKLOG_TASKS_DIR?.trim();
  if (configured) return resolve(configured);
  if (process.platform === "win32" && existsSync(WINDOWS_DEFAULT_TASKS_DIR)) {
    return WINDOWS_DEFAULT_TASKS_DIR;
  }
  return join(homedir(), "Documents", "frank", "Projects", "backlog", "tasks");
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
}

function fallbackTaskId(fileName: string): string {
  const stem = basename(fileName, ".md").trim();
  const prefix = /^([A-Za-z]+-\d+)\b/.exec(stem);
  return prefix ? prefix[1]!.toUpperCase() : stem;
}

export function parseBacklogTaskMarkdown(content: string, fileName: string): BacklogTask | null {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;
  const frontmatterText = match[2] ?? "";
  const body = match[3] ?? "";
  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatterText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : fallbackTaskId(fileName);
  const title = typeof record.title === "string" && record.title.trim() ? record.title.trim() : basename(fileName, ".md");
  const ordinal = typeof record.ordinal === "number" && Number.isFinite(record.ordinal) ? record.ordinal : null;
  const createdDate = typeof record.created_date === "string" && record.created_date.trim() ? record.created_date.trim() : null;

  return {
    id,
    title,
    status: normalizeBacklogStatus(record.status),
    priority: normalizeBacklogPriority(record.priority),
    labels: stringList(record.labels),
    references: stringList(record.references),
    createdDate,
    ordinal,
    description: extractBacklogDescription(body),
    fileName,
  };
}

export function replaceTaskStatusInMarkdown(content: string, nextStatus: BacklogStatus): string | null {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;
  const eol = match[1] ?? "\n";
  const frontmatter = match[2] ?? "";
  const body = match[3];
  const lines = frontmatter.split(/\r?\n/);
  const statusIndex = lines.findIndex((line) => /^status\s*:/.test(line));
  const statusLine = `status: ${nextStatus}`;
  if (statusIndex >= 0) {
    lines[statusIndex] = statusLine;
  } else {
    lines.push(statusLine);
  }
  const updatedFrontmatter = `---${eol}${lines.join(eol)}${eol}---`;
  return body === undefined ? updatedFrontmatter : `${updatedFrontmatter}${eol}${body}`;
}

function readTaskEntries(tasksDir: string): Array<{ filePath: string; content: string; task: BacklogTask }> {
  const entries = readdirSync(tasksDir, { withFileTypes: true });
  const results: Array<{ filePath: string; content: string; task: BacklogTask }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    const filePath = join(tasksDir, entry.name);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const task = parseBacklogTaskMarkdown(content, entry.name);
    if (task) results.push({ filePath, content, task });
  }
  return results;
}

export function listBacklogTasks(tasksDir = defaultBacklogTasksDir()): BacklogTaskListResponse {
  if (!existsSync(tasksDir)) {
    return { tasks: [], tasksDir, exists: false };
  }
  const tasks = readTaskEntries(tasksDir)
    .map((entry) => entry.task)
    .sort((a, b) => compareBacklogTasks(a, b));
  return { tasks, tasksDir, exists: true };
}

export function updateBacklogTaskStatus(
  taskId: string,
  nextStatus: BacklogStatus,
  tasksDir = defaultBacklogTasksDir(),
): BacklogTask | null {
  if (!isBacklogStatus(nextStatus)) {
    throw new Error(`Unsupported backlog status: ${String(nextStatus)}`);
  }
  const needle = taskId.trim();
  if (!needle || !existsSync(tasksDir)) return null;
  const entries = readTaskEntries(tasksDir);
  const found = entries.find((entry) => entry.task.id === needle)
    ?? entries.find((entry) => entry.task.id.toLowerCase() === needle.toLowerCase());
  if (!found) return null;

  const updatedContent = replaceTaskStatusInMarkdown(found.content, nextStatus);
  if (updatedContent === null) return null;
  writeFileAtomic(found.filePath, updatedContent);
  return parseBacklogTaskMarkdown(updatedContent, found.task.fileName);
}
