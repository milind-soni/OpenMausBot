export const BACKLOG_STATUSES = ["To Do", "In Progress", "Needs you", "Done"] as const;
export type BacklogStatus = (typeof BACKLOG_STATUSES)[number];

export const BACKLOG_PRIORITIES = ["high", "medium", "low"] as const;
export type BacklogPriority = (typeof BACKLOG_PRIORITIES)[number];

export interface BacklogTask {
  id: string;
  title: string;
  status: BacklogStatus;
  priority: BacklogPriority | null;
  labels: string[];
  references: string[];
  createdDate: string | null;
  ordinal: number | null;
  description: string | null;
  fileName: string;
}

export interface BacklogTaskListResponse {
  tasks: BacklogTask[];
  tasksDir: string;
  exists: boolean;
}

const STATUS_ALIASES: Record<string, BacklogStatus> = {
  "to do": "To Do",
  todo: "To Do",
  "to-do": "To Do",
  "in progress": "In Progress",
  in_progress: "In Progress",
  "in-progress": "In Progress",
  "needs you": "Needs you",
  needs_you: "Needs you",
  "needs-you": "Needs you",
  done: "Done",
  completed: "Done",
};

const STATUS_RANK: Record<BacklogStatus, number> = {
  "Needs you": 0,
  "In Progress": 1,
  "To Do": 2,
  Done: 3,
};

const PRIORITY_RANK: Record<BacklogPriority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function isBacklogStatus(value: unknown): value is BacklogStatus {
  return typeof value === "string" && (BACKLOG_STATUSES as readonly string[]).includes(value);
}

export function normalizeBacklogStatus(value: unknown): BacklogStatus {
  if (typeof value !== "string") return "To Do";
  const cleaned = value.trim().toLowerCase().replace(/\s+/g, " ");
  return STATUS_ALIASES[cleaned] ?? "To Do";
}

export function normalizeBacklogPriority(value: unknown): BacklogPriority | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().toLowerCase();
  return (BACKLOG_PRIORITIES as readonly string[]).includes(cleaned)
    ? (cleaned as BacklogPriority)
    : null;
}

export function extractBacklogDescription(body: string): string | null {
  const match = /<!--\s*SECTION:DESCRIPTION:BEGIN\s*-->([\s\S]*?)<!--\s*SECTION:DESCRIPTION:END\s*-->/i.exec(body);
  const raw = match ? match[1]! : "";
  const cleaned = raw.trim();
  return cleaned ? cleaned : null;
}

export function compareBacklogTasks(
  a: BacklogTask,
  b: BacklogTask,
  { groupByStatus = true }: { groupByStatus?: boolean } = {},
): number {
  if (groupByStatus) {
    const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (statusDiff !== 0) return statusDiff;
  }
  const rankA = a.priority ? PRIORITY_RANK[a.priority] : 3;
  const rankB = b.priority ? PRIORITY_RANK[b.priority] : 3;
  if (rankA !== rankB) return rankA - rankB;
  const ordA = a.ordinal ?? Number.POSITIVE_INFINITY;
  const ordB = b.ordinal ?? Number.POSITIVE_INFINITY;
  if (ordA !== ordB) return ordA - ordB;
  return a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: "base" });
}
