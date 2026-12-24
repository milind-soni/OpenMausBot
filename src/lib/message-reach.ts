import type { WireMessage } from "../../shared/wire";
import { activeLocale, t } from "@/lib/i18n";

const listOf = (names: readonly string[]) => new Intl.ListFormat(activeLocale(), { type: "conjunction" }).format(names);

/** The quiet line under a person's own room line that tagged someone: whom it reached, which bots it woke, and who can't
 * see the thread. */
export function reachWords(reach: NonNullable<WireMessage["reach"]>): string {
  const blind = reach.people.filter((name) => reach.unseen.includes(name));
  const seeing = reach.people.filter((name) => !blind.includes(name));
  const away = reach.unseen.filter((name) => !blind.includes(name));
  const parts = [
    seeing.length ? t("room.reach.people", { names: listOf(seeing) }) : "",
    blind.length ? t("room.reach.blind", { names: listOf(blind) }) : "",
    reach.bots.length ? t("room.reach.bots", { names: listOf(reach.bots) }) : "",
    away.length ? t(away.length === 1 ? "room.reach.unseenOne" : "room.reach.unseen", { names: listOf(away) }) : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : t("room.reach.nobody");
}
