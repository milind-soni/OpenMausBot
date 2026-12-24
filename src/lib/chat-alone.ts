// A Switch AI pick made in Bot settings sets the bot's own model and moves the rescued chat. When the server refuses the
// bot's model (the bot has a room round on another thread, or this session may not change it), the chat still switches,
// alone, and the person is told the bot's model stayed. Any other failure is the save's own, as before.
import { t } from "@/lib/i18n";
import type { Action } from "@/state/store";

/** What the chat alone takes: `ask` when its own switch needs Ask permissions, not only the bot's. */
export interface ChatAlone { ask: boolean; name: string }

type Saved = { updateBotDefault?: boolean; resetApprovalToAsk?: boolean; orChatAlone?: ChatAlone };

/** The room-round refusal with an Ask reset (server/index.ts checkedTaskModelSwitch); the desktop's Ask bridge passes it on
 * as bare text, as it does the bot-busy one. */
const STOP_WORK = "Stop work in the selected scope";
/** The server's own line for a busy bot (server/user-errors.ts), which the bridge passes on in English in any app language. */
const BOT_BUSY = "the bot is working — stop it before changing models";

/** A refusal of the change, not a lost or failed request: an HTTP 403 or 409, or the same answer through the Ask bridge,
 * whose errors carry only the server's text. */
export function refusedChange(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (status !== undefined) return status === 403 || status === 409;
  const text = error instanceof Error ? error.message : "";
  return [STOP_WORK, BOT_BUSY, t("serverError.model.botBusy")].some((line) => text.includes(line));
}

export const keptNotice = (name: string): Action =>
  ({ type: "notice", notice: { kind: "note", botName: null, text: t("model.switch.botModelKept", { name }) } });

/** Saves `patch` (its fallback left out); when the bot's model is refused, saves the chat alone and tells `kept`. */
export async function saveOrChatAlone<P extends Saved, T>(patch: P, save: (sent: Omit<P, "orChatAlone">) => Promise<T>,
  kept: (notice: Action) => void): Promise<T> {
  const { orChatAlone: fallback, ...sent } = patch;
  try {
    return await save(sent);
  } catch (error) {
    if (!fallback || !sent.updateBotDefault || !refusedChange(error)) throw error;
    const { resetApprovalToAsk, ...rest } = sent;
    const saved = await save({ ...rest, updateBotDefault: false, ...(resetApprovalToAsk && fallback.ask ? { resetApprovalToAsk } : {}) } as Omit<P, "orChatAlone">);
    kept(keptNotice(fallback.name));
    return saved;
  }
}
