import { Fragment, type RefObject } from "react";
import { Users } from "lucide-react";
import type { Bot } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { normalizeState } from "@/lib/mascot";
import { mentionRowDescription } from "@/lib/mentions";
import type { AppMention } from "@/lib/app-mentions";
import { BotAvatar } from "./Avatar";
import { ComposerMenuRow } from "./ComposerMenuRow";
import type { MenuMotion } from "./MenuMotion";
import { MENU_LABEL } from "./menu-recipe";
import { PersonFace } from "./TeamOwner";
import { ServiceIcon } from "./ServiceIcon";
import { DEVS_TAG } from "../../shared/devs-mention";

/** One row of the @ list: a bot, a teammate on a Team Cloud, a connected app the bot may use, a whole department,
 * everyone, or (typed, never offered) the MausBot team (@devs). */
export type MentionChoice = { id: string; name: string; bot?: Bot; person?: TeamPerson; app?: AppMention; team?: { count: number }; all?: { count: number }; devs?: true };

type MentionSection = "people" | "bots" | "apps" | "groups";
const SECTIONS: readonly MentionSection[] = ["people", "bots", "apps", "groups"];
const SECTION_LABELS = { people: "composer.mention.people", bots: "composer.mention.bots", apps: "composer.mention.apps", groups: "composer.mention.groups" } as const;
const sectionOf = (choice: MentionChoice): MentionSection => (choice.person ? "people" : choice.bot ? "bots" : choice.app ? "apps" : "groups");

/** The @ list in the order it is drawn, People, then Bots, then Apps, then Groups, each keeping its best matches first:
 * the arrow keys and Enter walk this order. */
export function inMentionSections<T extends MentionChoice>(choices: readonly T[]): T[] {
  return SECTIONS.flatMap((section) => choices.filter((choice) => sectionOf(choice) === section));
}

/** The query to say "No one called … here" for: a typed name with nothing to match it, before any space ends it. @devs,
 * a bug report, is never offered but is no one's name either. */
export function unmatchedMention(query: string | undefined, choices: readonly unknown[]): string | null {
  const name = query?.trim();
  return name && !choices.length && !/\s/.test(query!) && !DEVS_TAG.startsWith(name.toLowerCase()) ? name : null;
}

/** Picking a name ends it with a space; a space typed straight after that one is the same space. `at`: where the
 * picked name's space ends, while it ends the text. */
export const typedSpaceAgain = (text: string, next: string, at: number | null): boolean => at === text.length && next === `${text} `;

/** The @ list's rows for a Team Cloud's teammates. */
export function teammateChoices(people: readonly TeamPerson[]): MentionChoice[] {
  return people.map((person) => ({ id: `person:${person.email}`, name: person.name, person }));
}

/** The composer's @ list, shared by every composer that tags bots. `unmatched`: the name typed when nothing matches it. */
export function MentionMenu({ listRef, motion, choices, highlight, onPick, onHighlight, className, unmatched }: {
  listRef: RefObject<HTMLDivElement | null>;
  motion: MenuMotion;
  choices: MentionChoice[];
  highlight: number;
  onPick: (choice: MentionChoice) => void;
  onHighlight: (index: number) => void;
  className?: string;
  unmatched?: string | null;
}) {
  if (!motion.shown) return null;
  const sheet = cn("absolute bottom-full start-2 z-20 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", motion.className, className);
  if (!choices.length) {
    return unmatched ? <div role="status" data-mention-unmatched className={cn(sheet, "px-3 py-2.5 text-[13px] leading-[18px] text-ink-secondary")} {...motion.exitProps}>
      {t("composer.mention.noMatch", { name: unmatched })}
    </div> : null;
  }
  const headed = new Set(choices.map(sectionOf)).size > 1;
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t("composer.mention.aria")}
      className={sheet} {...motion.exitProps}
    >
      {choices.map((choice, i) => {
        const section = sectionOf(choice);
        const description = choice.person ? "" : mentionRowDescription(choice.bot ? { kind: "bot", title: choice.bot.title.trim() || (choice.bot.chiefOfStaff ? t("chat.chiefOfStaff") : "") }
          : choice.app ? { kind: "app" } : choice.team ? { kind: "team", count: choice.team.count }
            : choice.all ? { kind: "all", count: choice.all.count } : { kind: "everyone" });
        return (
          <Fragment key={choice.id}>
            {headed && (i === 0 || sectionOf(choices[i - 1]!) !== section) && <div role="presentation" data-mention-section={section} className={cn(MENU_LABEL, "px-3", i > 0 && "mt-1")}>{t(SECTION_LABELS[section])}</div>}
            <ComposerMenuRow
              id={`composer-mention-${choice.id}`}
              data-mention-index={i}
              role="option"
              aria-selected={i === highlight}
              onClick={() => onPick(choice)}
              onMouseEnter={() => onHighlight(i)}
              selected={i === highlight}
              icon={choice.bot ? (
                <BotAvatar
                  bot={choice.bot}
                  state={normalizeState(choice.bot.mascotExpression) ?? "happy"}
                  size={24}
                  animated={i === highlight}
                />
              ) : choice.person ? <PersonFace person={choice.person} size={24} /> : choice.app ? <ServiceIcon card={choice.app.card} className="size-6 rounded-md" /> : (
                <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                  <Users size={14} aria-hidden="true" />
                </span>
              )}
              name={choice.name}
              description={description || undefined}
            />
          </Fragment>
        );
      })}
    </div>
  );
}
