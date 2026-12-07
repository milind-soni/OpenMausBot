import { t } from "@/lib/i18n";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

/** Under a blank chat's first message when its conversation could not be made: why, and a way to send it again. */
export function NewChatUnsent({ botId }: { botId: string }) {
  const failed = useStoreSelector((state) => (state.newChat?.botId === botId ? state.newChat.pending?.failed : undefined));
  const dispatch = useStoreDispatch();
  if (!failed) return null;
  return (
    <div className="flex justify-end" role="alert">
      <div className="ui-pill gap-2 text-danger">
        <span title={failed}>{t("chat.newChatUnsent")}</span>
        <button type="button" className="underline" onClick={() => dispatch({ type: "retryNewChat", botId })}>{t("chat.retry")}</button>
      </div>
    </div>
  );
}
