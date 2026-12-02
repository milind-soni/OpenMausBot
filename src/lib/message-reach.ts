import type { WireMessage } from "../../shared/wire";
import { activeLocale, t } from "@/lib/i18n";

const listOf = (names: readonly string[]) => new Intl.ListFormat(activeLocale(), { type: "conjunction" }).format(names);

/** The quiet line under a person's own room line that tagged someone: whom it reached, which bots it woke, and who can't
 * see the thread. */
export function reachWords(reach: NonNullable<WireMessage["reach"]>): string {
  const parts = [
    reach.people.length ? t("room.reach.people", { names: listOf(reach.people) }) : "",
    reach.bots.length ? t("room.reach.bots", { names: listOf(reach.bots) }) : "",
    reach.unseen.length ? t(reach.unseen.length === 1 ? "room.reach.unseenOne" : "room.reach.unseen", { names: listOf(reach.unseen) }) : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : t("room.reach.nobody");
}
