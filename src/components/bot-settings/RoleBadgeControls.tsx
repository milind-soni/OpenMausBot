import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MAUS_COLOR_LABEL, MAUS_COLORS, type MausColor } from "@/lib/mascot";
import type { Bot } from "@/state/store";
import { ROLE_BADGE_STYLES, type RoleBadgeStyle } from "../../../shared/wire";
import { RoleBadge, roleBadgeHex } from "../BotRole";

const STYLE_LABEL = {
  text: "botSettings.roleBadge.style.text",
  outline: "botSettings.roleBadge.style.outline",
  solid: "botSettings.roleBadge.style.solid",
} as const;

const RAINBOW = "conic-gradient(#ff3b30, #ff9500, #ffcc00, #34c759, #00c7be, #007aff, #af52de, #ff2d55, #ff3b30)";

type BadgePatch = { roleBadgeStyle?: RoleBadgeStyle | null; roleBadgeColor?: string | null };

/** A live preview of the job badge, or nothing while it is plain text or the bot has no job. */
export function RoleBadgePreview({ bot }: { bot: Pick<Bot, "title" | "color" | "mascotBodyColor" | "roleBadgeStyle" | "roleBadgeColor"> }) {
  const style = bot.roleBadgeStyle ?? "text";
  const role = bot.title.trim();
  if (style === "text" || !role) return null;
  return <RoleBadge role={role} style={style} color={roleBadgeHex(bot)} />;
}

/** Style pills, then (for a chip) the palette, any colour, and a way back to the avatar colour. */
export function RoleBadgeControls({ bot, onPatch, pills }: {
  bot: Pick<Bot, "title" | "color" | "mascotBodyColor" | "roleBadgeStyle" | "roleBadgeColor">;
  onPatch: (patch: BadgePatch) => void;
  /** Render the style choice yourself (the panel uses its own segmented control); omit for plain pills. */
  pills?: boolean;
}) {
  const style = bot.roleBadgeStyle ?? "text";
  const hex = roleBadgeHex(bot);
  return (
    <div className="flex flex-col gap-2">
      {pills !== false && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("botSettings.roleBadge.title")}>
          {ROLE_BADGE_STYLES.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={style === option}
              data-role-badge-pill={option}
              onClick={() => onPatch({ roleBadgeStyle: option === "text" ? null : option })}
              className={cn(
                "rounded-full border px-3 py-1 text-[12.5px] transition-colors",
                style === option ? "border-accent bg-accent/15 text-ink" : "border-hairline text-ink-secondary hover:text-ink",
              )}
            >
              {t(STYLE_LABEL[option])}
            </button>
          ))}
        </div>
      )}
      {style !== "text" && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("botSettings.roleBadge.color")}>
          {Object.entries(MAUS_COLORS).map(([name, value]) => (
            <button
              key={name}
              type="button"
              data-role-badge-color={name}
              aria-label={t(MAUS_COLOR_LABEL[name as MausColor])}
              title={t(MAUS_COLOR_LABEL[name as MausColor])}
              aria-pressed={hex === value.toLowerCase()}
              onClick={() => onPatch({ roleBadgeColor: value.toLowerCase() })}
              className={cn("size-5 rounded-full", hex === value.toLowerCase() && "ring-2 ring-ink/80 ring-offset-2 ring-offset-card")}
              style={{ background: value }}
            />
          ))}
          <label className="relative size-5 cursor-pointer rounded-full p-[3px]" title={t("botSettings.roleBadge.custom")} style={{ background: RAINBOW }}>
            <span className="block size-full rounded-full bg-card" />
            <input
              type="color"
              className="absolute inset-0 size-full cursor-pointer opacity-0"
              aria-label={t("botSettings.roleBadge.custom")}
              value={hex}
              onChange={(event) => onPatch({ roleBadgeColor: event.target.value.toLowerCase() })}
            />
          </label>
          {bot.roleBadgeColor && (
            <button type="button" data-role-badge-color-reset onClick={() => onPatch({ roleBadgeColor: null })}
              className="ms-1 text-[12px] text-ink-secondary hover:text-ink">{t("botSettings.roleBadge.reset")}</button>
          )}
        </div>
      )}
    </div>
  );
}
