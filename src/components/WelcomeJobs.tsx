import { AlarmClock, CalendarDays, ClipboardList, CodeXml, FileSearch, FolderOpen, Images, LayoutDashboard, ListChecks, Mail, MessagesSquare, Moon, ReceiptText, Repeat2, Route, Sunrise, TestTubeDiagonal, Wallet, type LucideIcon } from "lucide-react";
import type { MouseEvent } from "react";
import { instanceTakesImages } from "@/lib/composer-attachments";
import { draftAttachmentNames, isDraftAttachmentPending, startComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { goals, goalTeam, type Goal } from "@/lib/goal-roles";

type Starter = { id: string; icon: LucideIcon; title: LocaleKey; hint: LocaleKey; start: LocaleKey; files?: boolean };
/** A card as it is drawn, its words read. One the bot's owner wrote is plain text; its start goes into the message box with a space after it, for the person to finish. */
type ShownStarter = { id: string; icon: LucideIcon; title: string; hint: string; start: string; files?: boolean; own?: true };
const comparison: Starter = {
  id: "compare", icon: Images, title: "chat.welcome.compare", hint: "chat.welcome.compareHint", start: "chat.welcome.compareStart", files: true,
};
const duplicates: Starter = {
  id: "duplicates", icon: ReceiptText, title: "chat.welcome.duplicates", hint: "chat.welcome.duplicatesHint", start: "chat.welcome.duplicatesStart", files: true,
};
const notes: Starter = {
  id: "notes", icon: ClipboardList, title: "chat.welcome.notes", hint: "chat.welcome.notesHint", start: "chat.welcome.notesStart",
};
const computer: Starter = {
  id: "computer", icon: FolderOpen, title: "chat.welcome.downloads", hint: "chat.welcome.downloadsHint", start: "chat.welcome.downloadsStart",
};
const read = (starter: Starter): ShownStarter => ({ ...starter, title: t(starter.title), hint: t(starter.hint), start: t(starter.start) });
const startText = (starter: ShownStarter) => starter.start + (starter.id === "notes" ? "\n\n" : starter.own ? " " : "");

/** The cards the bot's owner wrote for it: one with no title or no start is left out, and four at most, as the server takes them. */
function ownCards(starters: Bot["starters"]): ShownStarter[] {
  return (starters ?? []).filter((starter) => starter.title.trim() && starter.start.trim()).slice(0, 4)
    .map((starter, index) => ({ id: `own-${index}`, icon: MessagesSquare, title: starter.title, hint: starter.hint ?? "", start: starter.start, own: true }));
}

const goalIcons = {
  business: [LayoutDashboard, Route, Mail, MessagesSquare],
  app: [LayoutDashboard, Route, CodeXml, TestTubeDiagonal],
  life: [Sunrise, CalendarDays, ListChecks, Moon],
  money: [Wallet, FileSearch, AlarmClock, Repeat2],
} satisfies Record<Goal, LucideIcon[]>;

function specialistTasks(bot: Bot): Starter[] | undefined {
  for (const goal of goals) {
    const index = goalTeam(goal).findIndex(({ role }) => bot.title === role && bot.description === role);
    if (index < 0) continue;
    const order = index === 0 ? [0, 1, 2, 3] as const : [2, 3, 0, 1] as const;
    return order.map((n) => ({
      id: goal + n, icon: goalIcons[goal][n],
      title: `chat.task.${goal}.${n}.title`, hint: `chat.task.${goal}.${n}.hint`, start: `chat.task.${goal}.${n}.start`,
    }));
  }
}

export function WelcomeJobs({ bot, hasComputer, intro = false }: { bot: Bot; hasComputer?: boolean; intro?: boolean }) {
  const takesImages = useStoreSelector((s) => instanceTakesImages(s.instances, bot.modelSelection.instanceId));
  const files = !isPlaceId(bot.id);
  const screenshots = files && takesImages;
  const compare: Starter = screenshots ? comparison : {
    ...comparison, icon: ReceiptText, title: "chat.welcome.compareText", hint: "chat.welcome.compareTextHint", files: false,
  };
  const own = intro ? [] : ownCards(bot.starters);
  const starters: ShownStarter[] = own.length ? own : ((!intro && specialistTasks(bot)) || [compare, ...(files ? [duplicates] : []), notes, ...(hasComputer ? [computer] : [])]).map(read);
  const start = (event: MouseEvent<HTMLButtonElement>, starter: ShownStarter) => {
    const composer = event.currentTarget.closest("main")?.querySelector('[data-tour="composer"]');
    const field = composer?.querySelector("textarea");
    if (!field || field.disabled) return;
    const draftId = `bot:${bot.id}:${bot.threadId}`;
    startComposerDraft(draftId, startText(starter), starters.map(startText));
    field.focus();
    requestAnimationFrame(() => field.setSelectionRange(field.value.length, field.value.length));
    if (starter.files && !isDraftAttachmentPending(draftId) && draftAttachmentNames(draftId).size === 0) {
      composer?.querySelector<HTMLInputElement>('input[type="file"]')?.click();
    }
  };

  return (
    <div className="@container flex w-full min-w-0 flex-col gap-2">
      {intro ? (
        <button type="button" data-starter={compare.id} className="ui-button self-start" onClick={(event) => start(event, read(compare))}>
          <compare.icon size={16} aria-hidden="true" />
          {t(compare.title)}
        </button>
      ) : (
        <ul aria-label={t("chat.welcome.starters")} className="grid grid-cols-1 gap-2 @md:grid-cols-2">
          {starters.map((starter) => (
            <li key={starter.id} className="contents">
              <button type="button" data-starter={starter.id} onClick={(event) => start(event, starter)}
                className="group/starter flex min-w-0 items-start gap-3 rounded-xl border border-hairline bg-menu px-4 py-3 text-start transition-colors hover:border-ink/30 hover:bg-ink/[0.03] active:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none">
                <starter.icon size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
                <span className="min-w-0">
                  <span className="block text-[14px] font-medium leading-5 text-ink">{starter.title}</span>
                  {starter.hint && <span className="mt-1 block text-[13px] leading-[18px] text-ink-secondary">{starter.hint}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
