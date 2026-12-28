import { putBack, type PutBack, type PutBackOptions } from "../checkpoints-keep.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";

export type PutBackFiles = (botId: string, key: string, undoKey: string, paths: string[], options?: PutBackOptions) => Promise<PutBack>;

export function createPutBackTurnFiles(store: Pick<Store, "messagesFor" | "patchMessage">, putBackFiles: PutBackFiles = putBack) {
  const running = new Set<string>();
  const putBackTurnFiles = async (bot: BotRecord, turnId: string, undo: boolean, anyBotBusy: () => boolean): Promise<{ status: number; body: object }> => {
    const turn = store.messagesFor(bot.threadId).find((msg) => msg.kind === "digest" && msg.turnId === turnId);
    const files = turn?.digest?.files;
    if (!turn || !files?.kept || files.truncated || turn.digest!.botId !== bot.id) return { status: 404, body: userError("serverError.files.notKept") };
    const flight = `${bot.id}:${turnId}`;
    if (undo !== (files.putBack === true) || running.has(flight)) return { status: 409, body: userError(undo ? "serverError.files.notPutBack" : "serverError.files.alreadyPutBack") };
    if (anyBotBusy()) return { status: 409, body: userError("serverError.files.botBusy") };
    running.add(flight);
    try {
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
  return Object.assign(putBackTurnFiles, { running: (botId: string, turnId: string) => running.has(`${botId}:${turnId}`) });
}

type PutBackTurnFiles = ReturnType<typeof createPutBackTurnFiles>;

/** Redo a step: only the latest step on the path, rerun from its own request, with its kept files put back first (a cut-short
 * list is refused). The refusal to answer, or null when the rerun may go ahead. `notYours` is the Put files back route's own
 * refusal: in a shared conversation the request's writer may run it again, but only someone who may change the
 * conversation may put its files back. */
export async function redoStep(store: Pick<Store, "activePath">, putBackTurnFiles: PutBackTurnFiles, bot: BotRecord, turnId: string, requestId: string,
  anyBotBusy: () => boolean, threadBusy: () => boolean, notYours: string | null = null): Promise<{ status: number; body: object } | null> {
  if (notYours) return { status: 403, body: { error: notYours } };
  const latestStep = () => {
    const path = store.activePath(bot.threadId);
    const at = path.findLastIndex((msg) => msg.kind === "digest");
    const step = path[at];
    const lastAsk = path.findLast((msg) => msg.role === "user" && msg.kind === "text");
    return step?.digest && lastAsk?.id === requestId && step.turnId === turnId && step.requestMessageId === requestId && step.digest.botId === bot.id ? step.digest : null;
  };
  const notLatest = { status: 409, body: userError("serverError.chat.notLatestStep") };
  const step = latestStep();
  if (!step) return notLatest;
  if (putBackTurnFiles.running(bot.id, turnId)) return { status: 409, body: userError("serverError.files.putBackRunning") };
  const files = step.files;
  if (files?.truncated) return { status: 404, body: userError("serverError.files.notKept") };
  if (files?.kept === false) return { status: 410, body: userError("serverError.files.noLongerKept") };
  if (!files?.kept || files.putBack) return null;
  const answer = await putBackTurnFiles(bot, turnId, false, anyBotBusy);
  if (answer.status !== 200) return answer;
  // The person may have switched versions, or a turn started, while the files went back; startTurn below marks this thread busy.
  return latestStep() && !threadBusy() ? null : { status: 409, body: userError("serverError.chat.redoFilesBackNotRun") };
}
