import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "@/lib/i18n";
import { setNewBotNameAsker, type NewBotAnswer, type NewBotAudience } from "@/lib/new-bot";
import { imeComposing } from "@/lib/send-key";
import { useStoreSelector } from "@/state/store-select";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { Select } from "./Select";

type Question = { department: string | undefined; answer: (value: NewBotAnswer | null) => void };

/** New bot on a team: the bot's name and who can use it, asked before it is made. Inside a department it is that
 * department's by default. */
export function NewBotNameHost() {
  const [question, setQuestion] = useState<Question | null>(null);
  const [name, setName] = useState("");
  const [audience, setAudience] = useState<NewBotAudience>("me");
  const teamName = useStoreSelector((state) => state.config?.team?.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setNewBotNameAsker((department) => new Promise((resolve) => {
      setName("");
      setAudience(department ? "department" : "me");
      setQuestion({ department, answer: resolve });
    }));
    return () => setNewBotNameAsker(null);
  }, []);
  const open = question !== null;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, [open]);
  if (!question) return null;
  const { department } = question;
  const done = (value: NewBotAnswer | null) => { setQuestion(null); question.answer(value); };
  const create = () => { if (name.trim()) done({ name: name.trim(), audience }); };
  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) done(null); }}>
      <form data-new-bot-name role="dialog" aria-modal="true" aria-labelledby="new-bot-name-title"
        className="ui-modal w-full max-w-[400px] p-5 text-ink"
        onSubmit={(event) => { event.preventDefault(); create(); }}
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
          if (event.key === "Escape") { event.stopPropagation(); done(null); }
          if (event.key !== "Tab") return;
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("input, select, button:enabled")];
          const first = controls[0], last = controls.at(-1);
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }}>
        <h2 id="new-bot-name-title" className="mb-3 truncate text-[17px] font-semibold">{department ? t("newBot.inDepartment", { department }) : t("sidebar.newBotSimple")}</h2>
        <label className="block text-[13px] text-ink-secondary">{t("botSettings.simple.name")}
          <input ref={input} value={name} maxLength={BOT_PROFILE_LIMITS.name} onChange={(event) => setName(event.target.value)}
            className="mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[14px] text-ink focus:border-focus focus:outline-none" />
        </label>
        <label data-new-bot-audience={audience} className="mt-3 flex items-center justify-between gap-3 text-[13px] text-ink-secondary">
          <span className="shrink-0">{t("newBot.whoCanUse")}</span>
          <Select size="sm" className="max-w-[65%]" value={audience} onChange={(event) => setAudience(event.target.value as NewBotAudience)}>
            {department && <option value="department">{t("newBot.audience.department", { department })}</option>}
            {!department && <option value="me">{t("newBot.audience.me")}</option>}
            <option value="everyone">{teamName ? t("teamSettings.everyone", { team: teamName }) : t("newBot.audience.everyone")}</option>
            {department && <option value="me">{t("newBot.audience.me")}</option>}
          </Select>
        </label>
        {department && audience === "me" && <p data-new-bot-outside className="mt-1.5 text-[12px] leading-4 text-ink-tertiary">{t("newBot.audience.meOutside", { department })}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={() => done(null)} className="ui-button ui-button-md rounded-full px-4">{t("common.cancel")}</button>
          <button type="submit" disabled={!name.trim()} className="ui-button ui-button-md ui-button-primary rounded-full px-4">{t("newBot.create")}</button>
        </div>
      </form>
    </div>, document.body,
  );
}
