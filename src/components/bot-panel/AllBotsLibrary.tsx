import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Library, X } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "../Avatar";
import { Select } from "../Select";
import { LibraryTab } from "./LibraryTab";

const ALL = "";

/** Every bot's Library in one window: each bot's pages, apps and files under its name, or one bot's through the filter.
 * With every bot shown, a bot that has made nothing yet is left out. */
export function AllBotsLibrary({ bots, onClose }: { bots: readonly Bot[]; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, onClose);
  const [picked, setOnly] = useState(ALL);
  // A picked bot that is no longer offered falls back to every bot.
  const only = bots.some((bot) => bot.id === picked) ? picked : ALL;
  const shown = only === ALL ? bots : bots.filter((bot) => bot.id === only);

  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="all-bots-library-title" tabIndex={-1} data-all-bots-library=""
        className="ui-modal animate-pop-in flex max-h-[min(720px,calc(100dvh-2rem))] w-full max-w-[640px] flex-col overflow-hidden text-ink shadow-2xl outline-none">
        <div className="flex items-center gap-3 px-5 py-3.5">
          <h2 id="all-bots-library-title" className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">{t("botPanel.library.allBots")}</h2>
          <Select size="sm" aria-label={t("botPanel.library.allBotsFilter")} value={only} onChange={(event) => setOnly(event.target.value)}
            className="max-w-[220px]">
            <option value={ALL}>{t("botPanel.library.allBotsEvery")}</option>
            {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </Select>
          <button type="button" onClick={onClose} aria-label={t("common.close")}
            className="ui-icon-button shrink-0 rounded-full">
            <X size={16} />
          </button>
        </div>
        <div className="ui-modal-divider" />
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-5">
          {shown.map((bot) => (
            <section key={bot.id} data-all-bots-library-bot={bot.id} className={only === ALL ? "has-[[data-panel-empty]]:hidden" : undefined}>
              <h3 className="mx-1 mt-5 flex items-center gap-2 text-[14px] font-medium text-ink">
                <BotAvatar bot={bot} state="happy" size={22} animated={false} />
                <span className="min-w-0 truncate">{bot.name}</span>
              </h3>
              <LibraryTab bot={bot} onOpened={onClose} />
            </section>
          ))}
          {only === ALL && (
            // Hidden while any bot's section above still shows something, so it only appears when all of them are empty.
            <p data-all-bots-library-empty="" className="[section:not(:has([data-panel-empty]))~&]:hidden px-3 py-7 text-center text-[13px] leading-[18px] text-ink-tertiary">
              {t("botPanel.library.allBotsEmpty")}
            </p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Opens every bot's Library from one bot's Library tab; shown only while there is more than one bot. */
export function AllBotsButton() {
  const bots = useStoreSelector((s) => s.bots);
  const shown = useMemo(() => bots.filter((bot) => !bot.hidden), [bots]);
  const [open, setOpen] = useState(false);
  if (shown.length < 2) return null;
  return (
    <>
      <div className="flex justify-end px-1 pt-2">
        <button type="button" data-library-all-bots="" onClick={() => setOpen(true)}
          className="ui-button ui-button-md border-transparent bg-transparent text-ink-secondary">
          <Library size={14} aria-hidden="true" />
          {t("botPanel.library.allBots")}
        </button>
      </div>
      {open && <AllBotsLibrary bots={shown} onClose={() => setOpen(false)} />}
    </>
  );
}
