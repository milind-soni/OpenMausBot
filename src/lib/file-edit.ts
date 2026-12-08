import { serverFetch } from "@/lib/relay-server";
import { serverErrorText } from "@/lib/server-error";
import type { FileEditOpenResponse, FileEditSaveResponse, FileEditVersionResponse } from "../../shared/file-edit";

export interface FileEditTarget { threadId: string; messageId: string; path: string }

export class FileEditError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | undefined) {
    super(message);
  }
}

async function call<T>(target: FileEditTarget, action: "open" | "save" | "version", body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await serverFetch(`/api/threads/${encodeURIComponent(target.threadId)}/messages/${encodeURIComponent(target.messageId)}/file/edit/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: target.path, ...body }),
    ...(signal ? { signal } : {}),
  });
  const parsed = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok || !parsed) throw new FileEditError(serverErrorText(parsed, parsed?.error ?? response.statusText), response.status, parsed?.code);
  return parsed;
}

export const openFileEdit = (target: FileEditTarget, signal?: AbortSignal) => call<FileEditOpenResponse>(target, "open", {}, signal);

const prefetched = new Map<string, { asked: Promise<FileEditOpenResponse>; answer?: FileEditOpenResponse }>();
const prefetchKey = (target: FileEditTarget) => JSON.stringify([target.threadId, target.messageId, target.path]);

export function prefetchFileEdit(target: FileEditTarget): void {
  const entry: { asked: Promise<FileEditOpenResponse>; answer?: FileEditOpenResponse } = { asked: openFileEdit(target) };
  entry.asked.then((answer) => { entry.answer = answer; }, () => undefined);
  prefetched.set(prefetchKey(target), entry);
}

export const answeredFileEdit = (target: FileEditTarget): FileEditOpenResponse | null => prefetched.get(prefetchKey(target))?.answer ?? null;

export function takeFileEdit(target: FileEditTarget): Promise<FileEditOpenResponse> {
  const key = prefetchKey(target);
  const entry = prefetched.get(key);
  prefetched.delete(key);
  return entry?.asked ?? openFileEdit(target);
}

export const saveFileEdit = (target: FileEditTarget, text: string, base: string, force = false) =>
  call<FileEditSaveResponse>(target, "save", { text, base, ...(force ? { force: true } : {}) });

export const readFileVersion = (target: FileEditTarget, id: string, signal?: AbortSignal) => call<FileEditVersionResponse>(target, "version", { id }, signal);

/** CodeMirror joins lines with "\n" unless told otherwise, so a file written with Windows line ends keeps them only when
 * the editor is given "\r\n". A file that mixes both is left to the default. */
export function lineSeparatorOf(text: string): "\r\n" | undefined {
  const crlf = text.split("\r\n").length - 1;
  if (!crlf) return undefined;
  return crlf === text.split("\n").length - 1 ? "\r\n" : undefined;
}
