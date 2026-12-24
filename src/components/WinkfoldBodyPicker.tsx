import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { BotBodyId } from "../../shared/bot-body";
import { WINKFOLD_PACKS, isWinkfoldBody, winkfoldAvatar, winkfoldPackBodies, type WinkfoldBodyId, type WinkfoldPack } from "../../shared/winkfold-bodies";

const packName = (pack: WinkfoldPack) => pack[0]!.toUpperCase() + pack.slice(1);

/** Winkfold's avatars in both look pickers: one pack at a time, opening on the pack the bot wears. */
export function WinkfoldBodyPicker({ body, headingClassName, renderBody }: {
  body: BotBodyId;
  headingClassName: string;
  renderBody: (id: WinkfoldBodyId) => ReactNode;
}) {
  const [pack, setPack] = useState<WinkfoldPack>(() => isWinkfoldBody(body) ? winkfoldAvatar(body).pack : WINKFOLD_PACKS[0]);
  return (
    <div data-winkfold-picker>
      <div className={headingClassName}>{t("botPanel.avatar.winkfold")}</div>
      <div className="flex flex-wrap gap-1 pb-2" role="group" aria-label={t("botPanel.avatar.winkfold")}>
        {WINKFOLD_PACKS.map((id) => (
          <button
            key={id}
            type="button"
            data-winkfold-pack={id}
            aria-pressed={pack === id}
            onClick={() => setPack(id)}
            className={cn(
              "rounded-full px-2.5 py-1 text-[12px]",
              pack === id ? "bg-ink/[0.15] text-ink" : "bg-ink/[0.04] text-ink-secondary hover:text-ink",
            )}
          >
            {packName(id)}
          </button>
        ))}
      </div>
      <div className="grid max-h-[200px] grid-cols-5 gap-1.5 overflow-y-auto" data-winkfold-bodies={pack}>
        {winkfoldPackBodies(pack).map(renderBody)}
      </div>
    </div>
  );
}
