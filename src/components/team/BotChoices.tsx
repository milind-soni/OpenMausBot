import { useState, type Ref } from "react";
import { Check } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { imeComposing } from "@/lib/send-key";
import type { Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { SHEET_ROW } from "../bot-access/ShareControls";
import { FIELD, ROW_NAME } from "./look";

/** The bots a person may put in a group chat: any they can use, except someone's own MausBot. */
export const groupableBots = (bots: readonly Bot[]): Bot[] =>
  bots.filter((bot) => !bot.hidden && !isPlaceId(bot.id) && !bot.defaultBot?.person && bot.yourAccess !== "view");

/** The mark at the end of a row that can be picked. */
export const RoundCheck = ({ checked }: { checked: boolean }) => (
  <span aria-hidden="true" className={cn("flex size-5 shrink-0 items-center justify-center rounded-full", checked ? "bg-ink text-app" : "border-[1.5px] border-ink/20")}>{checked && <Check size={14} strokeWidth={2.5} />}</span>
);

/** Bots to pick from: a search field, and a row each with a round check. */
export function BotChoices({ bots, picked, onToggle, search }: { bots: readonly Bot[]; picked: ReadonlySet<string>; onToggle: (id: string) => void; search?: Ref<HTMLInputElement> }) {
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLocaleLowerCase();
  const found = bots.filter((bot) => bot.name.toLocaleLowerCase().includes(wanted));
  return (
    <>
      <input ref={search} type="text" value={query} placeholder={t("room.create.search")} aria-label={t("room.create.search")} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={(event) => setQuery(event.target.value)} className={FIELD}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !wanted || imeComposing(event.nativeEvent)) return;
          event.preventDefault();
          if (!found[0]) return;
          onToggle(found[0].id);
          setQuery("");
        }} />
      <div data-bot-choices="" className="mt-2 flex h-60 flex-col overflow-y-auto overscroll-contain">
        {found.map((bot) => {
          const chosen = picked.has(bot.id);
          return (
            <button key={bot.id} type="button" role="checkbox" aria-checked={chosen} data-bot-choice={bot.id} onClick={() => onToggle(bot.id)}
              className={cn(SHEET_ROW, "w-full rounded-xl pe-[9px] outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus")}>
              <BotAvatar bot={bot} size={38} label="" animated={false} />
              <span dir="auto" className={cn(ROW_NAME, "flex-1")}>{bot.name}</span>
              <RoundCheck checked={chosen} />
            </button>
          );
        })}
        {!found.length && <p role="status" className="px-[9px] py-2 text-[14px] leading-5 text-ink-tertiary">{t("room.create.none")}</p>}
      </div>
    </>
  );
}

export function toggled(picked: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(picked);
  if (!next.delete(id)) next.add(id);
  return next;
}
