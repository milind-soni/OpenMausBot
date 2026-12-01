import { Crown } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";

import { MAUS_COLORS } from "@/lib/mascot";
import type { RoleBadgeStyle } from "../../shared/wire";

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

/** The text colour for a filled badge: dark or white, whichever has the higher contrast on `hex`. */
export function inkOn(hex: string): string {
  return contrast(hex, "#111111") >= contrast(hex, "#ffffff") ? "#111111" : "#ffffff";
}

/** The colour a bot's badge wears: its own pick, else its avatar's. */
export function roleBadgeHex(bot: Pick<Bot, "color" | "mascotBodyColor" | "roleBadgeColor">): string {
  return (bot.roleBadgeColor ?? bot.mascotBodyColor ?? MAUS_COLORS[bot.color] ?? "#888888").toLowerCase();
}

/** An outlined or filled chip holding the job, in the bot's badge colour. */
export function RoleBadge({ role, style, color }: { role: string; style: Exclude<RoleBadgeStyle, "text">; color: string }) {
  return (
    <span
      data-testid="bot-role-badge"
      data-role-badge={style}
      title={role}
      className="inline-block min-w-0 max-w-full shrink truncate rounded-md border px-1.5 text-[11.5px] font-medium leading-[17px]"
      style={style === "solid"
        ? { background: color, borderColor: color, color: inkOn(color) }
        : { borderColor: `${color}99`, color, background: `${color}1a` }}
    >
      <span className="sr-only">, </span>{role}
    </span>
  );
}

export function SidebarBotRole({ role, style, color }: { role: string; style?: RoleBadgeStyle | null; color?: string }) {
  if (style && style !== "text" && color) {
    return (
      <span className="@container ms-0.5 flex min-w-0 grow">
        <RoleBadge role={role} style={style} color={color} />
      </span>
    );
  }
  return (
    <span data-testid="bot-role" className="@container -ms-1.5 min-w-0 grow">
      <span title={role} className="block truncate ps-1.5 text-[13px] font-normal leading-[18px] text-ink-secondary @max-[3rem]:sr-only">
        <span className="sr-only">, </span>{role}
      </span>
    </span>
  );
}

export function ChatHeadRole({ bot }: { bot: Pick<Bot, "title" | "chiefOfStaff"> }) {
  const role = bot.title.trim();
  const repeatsChiefBadge = bot.chiefOfStaff && role.toLocaleLowerCase() === t("chat.chiefOfStaff").toLocaleLowerCase();
  if (!role || repeatsChiefBadge) return null;
  return (
    <span data-chathead-role className="flex min-w-0 max-w-fit grow basis-0">
      <span title={role} className="max-w-[16rem] truncate text-[13px] text-ink-secondary">{role}</span>
    </span>
  );
}

export function chiefOfStaffBadge(bot: Bot) {
  if (!bot.chiefOfStaff) return null;
  return (
    <span title={t("chat.chiefOfStaff")} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent @max-4xl/chathead:px-1.5">
      <Crown size={11} aria-hidden="true" /> <span className="@max-4xl/chathead:sr-only">{t("chat.chiefOfStaff")}</span>
    </span>
  );
}
