import { useEffect, useRef, useState } from "react";
import { ChevronDown, Mic } from "lucide-react";
import type { PointCardBridge, PointCardView } from "../../../shared/point-and-ask";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";

interface ListedBot { id: string; name?: string; hidden?: boolean; chiefOfStaff?: boolean; defaultBot?: { person?: string } | null }

/** The bot a point goes to: MausBot, this computer's own helper. */
export function pointBot(bots: ListedBot[]): ListedBot | null {
  return bots.find((bot) => bot.defaultBot && !bot.defaultBot.person?.trim())
    ?? bots.find((bot) => bot.chiefOfStaff && !bot.hidden)
    ?? null;
}

export function pointPlaceholder(view: Pick<PointCardView, "label" | "app"> | null): string {
  if (view?.label) return t("point.card.placeholder", { label: view.label });
  if (view?.app?.name) return t("point.card.placeholderApp", { app: view.app.name });
  return t("point.card.placeholderAny");
}

/** The input that opens beside what was pointed at. Escape closes it. */
export function PointCard({ bridge }: { bridge: PointCardBridge }) {
  const [view, setView] = useState<PointCardView | null>(null);
  const [text, setText] = useState("");
  const [bot, setBot] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => bridge.onShow((next) => {
    setView(next);
    setText("");
    requestAnimationFrame(() => field.current?.focus());
    void api<{ bots?: ListedBot[] }>("/api/bots?messages=0", { timeoutMs: 5_000 })
      .then((listing) => setBot(pointBot(listing.bots ?? [])?.name ?? null), () => setBot(null));
  }), [bridge]);

  return (
    <div className="flex h-screen w-screen overflow-hidden p-2">
      <div data-point-card="" data-side={view?.side} className="popover-surface flex w-full flex-col gap-2 rounded-xl p-3">
        <input ref={field} value={text} dir="auto" autoFocus
          aria-label={t("point.card.inputAria")}
          placeholder={pointPlaceholder(view)}
          className="w-full bg-transparent text-[15px] leading-6 text-ink outline-none placeholder:text-ink-tertiary"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); bridge.close(); }
            else if (event.key === "Enter") event.preventDefault();
          }} />
        <div className="flex items-center justify-between gap-2">
          <button type="button" className="ui-icon-button" disabled aria-label={t("point.card.voice")}><Mic size={16} aria-hidden="true" /></button>
          {bot && (
            <span data-point-bot="" className="inline-flex items-center gap-1 text-[13px] leading-5 text-ink-secondary">
              {t("point.card.to", { bot })}<ChevronDown size={14} aria-hidden="true" />
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
