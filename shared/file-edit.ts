export const FILE_EDIT_LIMITS = {
  /** The largest file a person can edit by hand in the pane, in bytes of UTF-8. */
  bytes: 2 * 1024 * 1024,
  /** Earlier versions kept for each file; the oldest goes first. */
  versions: 30,
  path: 1_024,
} as const;

/** Files a person can edit by hand beside the chat: Markdown, plain text and HTML pages. */
export function isHandEditableName(name: string): boolean {
  return /\.(md|markdown|txt|html?)$/i.test(name);
}

/** One saved state of a file. "you": a save from the pane. "before": what the file held when the person saved over it,
 * usually the bot's last write. */
export interface FileVersion {
  id: string;
  at: number;
  by: "you" | "before";
  bytes: number;
  sha: string;
}

/** POST /api/threads/:threadId/messages/:messageId/file/edit/open, body { path }: the file as it is on disk now. */
export interface FileEditOpenResponse {
  /** The file the bot wrote, as the message names it; comments and saves use this path. */
  path: string;
  text: string;
  sha: string;
  /** Newest first. */
  versions: FileVersion[];
}

/** POST …/file/edit/save, body { path, text, base, force? }. `base` is the sha the person started from; a file changed
 * since then answers 409 with code "file_changed" unless `force`. */
export interface FileEditSaveResponse {
  sha: string;
  versions: FileVersion[];
}

/** POST …/file/edit/version, body { path, id }. */
export interface FileEditVersionResponse {
  text: string;
  version: FileVersion;
}
