import { useState } from "react";

import { lastRequests } from "@/lib/automation-note";
import { t } from "@/lib/i18n";
import { visibleMessages } from "@/state/snapshot-navigation";
import type { Bot, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { resolveTaskRouting } from "../../shared/model-routing";
import { ConfirmDialog } from "./ConfirmDialog";
import { useMayAct } from "./SharedQueueLine";

interface Props { botId: string; threadId: string; message: Message }

/** A plain reply, or the digest of a turn that called no tools and changed no files or memory. */
function didNothing({ kind, digest }: Message): boolean {
  if (kind !== "digest" || !digest) return kind === "text";
  // A bot with a work folder records its files even when none changed.
  const { files } = digest;
  const changed = files && (files.changed.length || files.added.length || files.deleted.length || files.truncated);
  return !digest.toolCalls && !changed && !digest.memory.length;
}

/** Whether the request can run again on the advanced tier, and whether doing so could repeat an action. */
export function advancedRetryState(bot: Bot, threadId: string, message: Message, defaults: Parameters<typeof resolveTaskRouting>[1]): "none" | "run" | "confirm" {
  const tier = message.taskRoute?.tier;
  if (bot.busy || bot.threadId !== threadId || (tier !== "free" && tier !== "daily")) return "none";
  if (!message.text || message.via === "api" || message.id.startsWith("optimistic-")) return "none";
  // The wire always carries the model a thread runs on; only followsBotModel says it was picked for this thread.
  if (bot.tasks?.find((task) => task.threadId === threadId)?.followsBotModel === false) return "none";
  const routing = resolveTaskRouting(bot, defaults);
  if (!routing.enabled || !routing.tiers?.advanced) return "none";
  const path = visibleMessages(bot);
  // The server refuses anything but the newest user line, a peer's included.
  const newest = path.findLast((line) => line.role === "user" && line.kind === "text");
  if (newest?.id !== message.id || lastRequests(path).typed?.id !== message.id) return "none";
  // Anything else after the request may mean something was already done.
  return path.slice(path.findIndex((line) => line.id === message.id) + 1).every(didNothing) ? "run" : "confirm";
}

/** Runs the latest request once more on the advanced tier, without pinning the conversation's model. */
export function RetryAdvanced({ botId, threadId, message }: Props) {
  const bot = useStoreSelector((state) => state.bots.find((one) => one.id === botId));
  const defaults = useStoreSelector((state) => state.config?.taskRoutingDefaults);
  const dispatch = useStoreDispatch();
  const mayAct = useMayAct();
  const [asking, setAsking] = useState(false);
  const state = bot ? advancedRetryState(bot, threadId, message, defaults) : "none";
  if (state === "none" || !mayAct(message.sender)) return null;
  const run = () => {
    setAsking(false);
    dispatch({ type: "editMessage", botId, threadId, messageId: message.id, text: message.text!, advancedRetry: true });
  };
  return (
    <>
      <button type="button" data-retry-advanced onClick={state === "confirm" ? () => setAsking(true) : run} className="mt-1 text-[11px] text-ink-tertiary underline hover:text-ink">
        {t("chat.retryAdvanced")}
      </button>
      <ConfirmDialog open={asking} title={t("chat.retryAdvanced.title")} body={t("chat.retryAdvanced.body")} confirmLabel={t("chat.retryAdvanced.confirm")} tone="neutral" onCancel={() => setAsking(false)} onConfirm={run} />
    </>
  );
}
