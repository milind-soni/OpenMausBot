import { putBack, type PutBack } from "../checkpoints-keep.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";

export type PutBackFiles = (botId: string, key: string, undoKey: string, paths: string[]) => Promise<PutBack>;

/** Puts a kept turn's files back as they were before it, or undoes that, and marks the turn's digest so the chip shows which. */
export function createPutBackTurnFiles(store: Pick<Store, "messagesFor" | "patchMessage">, putBackFiles: PutBackFiles = putBack) {
  /** `<bot>:<turn>` of each put-back running now. */
  const running = new Set<string>();
  return async (bot: BotRecord, turnId: string, undo: boolean, anyBotBusy: () => boolean): Promise<{ status: number; body: object }> => {
    const turn = store.messagesFor(bot.threadId).find((msg) => msg.kind === "digest" && msg.turnId === turnId);
    const files = turn?.digest?.files;
    if (!turn || !files?.kept || files.truncated || turn.digest!.botId !== bot.id) return { status: 404, body: userError("serverError.files.notKept") };
    // Undo only what was put back, and put back only once: a second run would keep the files as they are now in place of
    // the version it is meant to protect.
    const flight = `${bot.id}:${turnId}`;
    if (undo !== (files.putBack === true) || running.has(flight)) return { status: 409, body: userError(undo ? "serverError.files.notPutBack" : "serverError.files.alreadyPutBack") };
    if (anyBotBusy()) return { status: 409, body: userError("serverError.files.botBusy") };
    running.add(flight);
    try {
      // The version before the turn is kept under the turn's id, the files as they were before a put-back under `<turn>-undo`.
      const result = await putBackFiles(bot.id, undo ? `${turnId}-undo` : turnId, undo ? turnId : `${turnId}-undo`, [...files.changed, ...files.added, ...files.deleted]);
      const gone = !result.ok && result.reason === "gone";
      const latest = store.messagesFor(bot.threadId).find((msg) => msg.id === turn.id)?.digest;
      if ((result.ok || gone) && latest?.files) {
        const next = result.ok ? { ...latest.files, putBack: !undo } : undo ? { ...latest.files, putBack: false } : { ...latest.files, kept: false };
        store.patchMessage(bot.threadId, turn.id, { digest: { ...latest, files: next } });
      }
      if (!result.ok) return { status: gone ? 410 : 500, body: userError(gone ? "serverError.files.noLongerKept" : "serverError.files.putBackFailed") };
      return { status: 200, body: { ok: true } };
    } finally {
      running.delete(flight);
    }
  };
}
