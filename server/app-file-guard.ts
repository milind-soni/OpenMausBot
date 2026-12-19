// Where a run nobody is watching would send on a file a connected app gave (app-file-origins.ts): a connected-app upload,
// a mail attachment through OpenMausBot's Email tools, or a file the bot hands a web page in its browser. Each asks here.
// Work a teammate does for such a run counts as unwatched too: handed work inherits a run's unattended mark only where
// the run carries one, and a scheduled run carries none, so the hand-off chain is walked here.
import { createReadStream, statSync } from "node:fs";
import { createHash } from "node:crypto";

import { FILE_MAX_BYTES } from "../shared/upload-limits.ts";
import { UNATTENDED_CANNOT_SEND_APP_FILE, type AppFileOrigins } from "./app-file-origins.ts";

interface HandedNode { botId: string; threadId: string; parentId?: string }

export interface AppFileSendGuardDeps {
  origins: Pick<AppFileOrigins, "cameFromApp">;
  /** Only where the server saves app files (My Cloud). */
  applies: () => boolean;
  /** A run nobody is watching in this very conversation (app-file-origins.ts unattendedRun). */
  unwatched(botId: string, threadId: string): boolean;
  /** The hand-offs running now (coordinator.active), and one by id. */
  handoffs(): readonly HandedNode[];
  handoff(id: string): HandedNode | undefined;
}

const MAX_CHAIN = 16;

async function sha256OfFile(path: string): Promise<string | undefined> {
  try {
    // No file larger than an app file can be a copy of one.
    if (statSync(path).size > FILE_MAX_BYTES) return undefined;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

export function createAppFileSendGuard(deps: AppFileSendGuardDeps) {
  /** This conversation's run, or a run that handed it work, has nobody watching. */
  function unattended(botId: string, threadId: string): boolean {
    if (deps.unwatched(botId, threadId)) return true;
    let node = deps.handoffs().find((one) => one.threadId === threadId && one.botId === botId);
    for (let step = 0; node?.parentId && step < MAX_CHAIN; step += 1) {
      node = deps.handoff(node.parentId);
      if (node && deps.unwatched(node.botId, node.threadId)) return true;
    }
    return false;
  }

  const watched = (botId: string, threadId: string) => !deps.applies() || !unattended(botId, threadId);

  return {
    unattended,
    /** Files an app call would upload, each with its bytes' SHA-256 when known: the refusal, or null. */
    uploadRefusal(botId: string, threadId: string, files: ReadonlyArray<{ path: string; sha256?: string }>): string | null {
      if (!files.length || watched(botId, threadId)) return null;
      return files.some((file) => deps.origins.cameFromApp(file.path, file.sha256)) ? UNATTENDED_CANNOT_SEND_APP_FILE : null;
    },
    /** Files on disk the bot hands a web page: the refusal, or null. */
    async pageRefusal(botId: string, threadId: string, paths: readonly string[]): Promise<string | null> {
      if (!paths.length || watched(botId, threadId)) return null;
      for (const path of paths) if (deps.origins.cameFromApp(path, await sha256OfFile(path))) return UNATTENDED_CANNOT_SEND_APP_FILE;
      return null;
    },
    /** A file the Email tools would attach: throws the refusal, worded for the Email tool's own "could not be attached:" line. */
    checkAttachment(botId: string, threadId: string, path: string, content: Uint8Array): void {
      if (watched(botId, threadId)) return;
      const sha256 = createHash("sha256").update(content).digest("hex");
      if (deps.origins.cameFromApp(path, sha256)) throw new Error(UNATTENDED_CANNOT_SEND_APP_FILE.replace(/\.$/, ""));
    },
  };
}

export type AppFileSendGuard = ReturnType<typeof createAppFileSendGuard>;
