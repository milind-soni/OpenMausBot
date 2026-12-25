import { FIELD_EDGE } from "./SettingsPrimitives";
import { useEffect, useSyncExternalStore } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { createAboutMeDraft } from "./about-me-draft";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const drafts = new WeakMap<object, ReturnType<typeof createAboutMeDraft>>();

/** The rules as they are typed, saved a moment after each change and when the page closes. Null for someone who may not
 * change them: the server sends them to nobody else. */
export function useEveryBotRules() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const confirmed = state.config?.everyBotRules;
  let controller = drafts.get(dispatch);
  if (!controller) {
    controller = createAboutMeDraft(confirmed ?? "", async (sent) => {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ everyBotRules: sent }), timeoutMs: 10_000 });
      dispatch({ type: "configStatus", config });
    });
    drafts.set(dispatch, controller);
  }
  const { value, status } = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { confirm, edit, flush } = controller;
  useEffect(() => { confirm(confirmed ?? ""); }, [confirm, confirmed]);
  useEffect(() => () => { void flush(); }, [flush]);
  return confirmed === undefined ? null : { value, status, edit, flush };
}

export function EveryBotRules() {
  const rules = useEveryBotRules();
  if (!rules) return null;
  const { value, status, edit, flush } = rules;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor="profile-every-bot-rules" className="text-[13px] font-medium leading-[18px] text-ink">{t("settings.profile.everyBotRules")}</label>
      <textarea id="profile-every-bot-rules" value={value} rows={4} maxLength={24_000}
        placeholder={t("settings.profile.everyBotRulesPlaceholder")}
        onChange={(event) => edit(event.target.value)}
        onBlur={() => void flush()}
        className={`min-h-[96px] w-full resize-none rounded-lg ${FIELD_EDGE} bg-app px-2 py-1.5 text-[13px] leading-5 text-ink placeholder:text-ink-tertiary focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-focus`}
      />
      <div className="text-[12px] leading-4 empty:hidden" role="status">
        {status === "saving" && <span className="text-ink-secondary">{t("settings.profile.saving")}</span>}
        {status === "saved" && <span className="text-success">{t("settings.profile.saved")}</span>}
        {status === "error" && <span className="text-danger">{t("settings.profile.saveError")} {" "}
          <button type="button" onClick={() => void flush()} className="underline">{t("settings.profile.retry")}</button>
        </span>}
      </div>
    </div>
  );
}
