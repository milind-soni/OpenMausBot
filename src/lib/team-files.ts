import type { TeamFileView, TeamFilesRefusal } from "../../shared/team-files";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { t } from "./i18n";
import { relativeTime } from "./memory";
import { serverFetch } from "./relay-server";

export const TEAM_FILES = "/api/team-files";
export const PREVIEW_MAX_BYTES = 1024 * 1024;
export const DEFAULT_UPLOAD_MAX = 100 * 1024 ** 2;
export const DEFAULT_CAP = 5 * 1024 ** 3;
const TEXT = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "log"]);
const PICTURE = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const REFUSALS: Partial<Record<TeamFilesRefusal, LocaleKey>> = {
  exists: "teamFiles.error.exists", forbidden: "teamFiles.error.forbidden", not_found: "teamFiles.error.notFound",
  bad_path: "teamFiles.error.badName", link: "teamFiles.error.badName",
};

const extension = (name: string) => (name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "");
export const previewKind = (name: string): "text" | "picture" | null => (TEXT.has(extension(name)) ? "text" : PICTURE.has(extension(name)) ? "picture" : null);
export const fileUrl = (path: string, download = false) => `${TEAM_FILES}/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
export const joinPath = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

export function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 ? value : value < 10 ? Number(value.toFixed(1)) : Math.round(value)} ${units[unit]}`;
}

/** "Changed by Mira with Payroll · 2 hr ago", from the last recorded change. */
export function changedLine(entry: Pick<TeamFileView, "last">, now = Date.now()): string | null {
  const last = entry.last;
  if (!last) return null;
  const person = last.person || t("teamFiles.someone"), when = relativeTime(last.at, now);
  if (last.action === "uploaded") return t("teamFiles.uploaded", { person, when });
  if (last.action === "folder") return t("teamFiles.made", { person, when });
  if (last.bot) return last.person ? t("teamFiles.changedWith", { person, bot: last.bot, when }) : t("teamFiles.changedBy", { person: last.bot, when });
  return t("teamFiles.changedBy", { person, when });
}

/** The words for a refusal the routes answered with, in the person's language; `otherwise` where they gave no reason. */
export function refusalText(error: unknown, limits: { uploadMax: number; cap: number }, otherwise = t("teamFiles.error.failed")): string {
  const body = error instanceof ApiError ? error.body : (error as { body?: Record<string, unknown> } | null)?.body;
  const code = typeof body?.code === "string" ? body.code as TeamFilesRefusal : null;
  if (code === "too_large") return t("teamFiles.error.tooLarge", { mb: Math.round(limits.uploadMax / 1024 ** 2) });
  if (code === "full") return t("teamFiles.error.full", { gb: Math.round(limits.cap / 1024 ** 3) });
  // A 413 without the server's own reason: something in front of the server takes less in one request than the server does.
  if (!code && (error as { status?: unknown } | null)?.status === 413) return t("error.plain.tooLarge");
  const reason = code && REFUSALS[code];
  return reason ? t(reason) : otherwise;
}

/** One file up, the bytes as the request body. One over `uploadMax` is refused here, as the server would refuse it: over
 * a relay link the whole body is read into the page before it is sent. */
export async function uploadFile(folder: string, file: File, uploadMax: number): Promise<void> {
  if (file.size > uploadMax) throw new ApiError("413", 413, { code: "too_large" satisfies TeamFilesRefusal });
  const res = await serverFetch(`${TEAM_FILES}/file?path=${encodeURIComponent(folder)}&name=${encodeURIComponent(file.name)}`, {
    method: "PUT", body: file, headers: { "content-type": "application/octet-stream" },
  });
  if (!res.ok) throw new ApiError(`${res.status}`, res.status, await res.json().catch(() => ({})));
}
