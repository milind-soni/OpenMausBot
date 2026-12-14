import { putBack, type PutBack, type PutBackOptions } from "../checkpoints-keep.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";

export type PutBackFiles = (botId: string, key: string, undoKey: string, paths: string[], options?: PutBackOptions) => Promise<PutBack>;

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
      // The version before the turn stays under the turn's id. A put-back keeps the files as they were under `<turn>-undo`,
      // which Undo puts back and then drops; Undo keeps the files it replaces under `<turn>-redo`.
      const paths = [...files.changed, ...files.added, ...files.deleted];
      const idle = () => !anyBotBusy();
      const result = undo
        ? await putBackFiles(bot.id, `${turnId}-undo`, `${turnId}-redo`, paths, { idle, replaceUndo: true, dropSource: true })
        : await putBackFiles(bot.id, turnId, `${turnId}-undo`, paths, { idle });
      if (!result.ok && result.reason === "busy") return { status: 409, body: userError("serverError.files.botBusy") };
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
