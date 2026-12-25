import { useEffect, useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useReady } from "@/lib/once-ready";
import type { Bot } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { EntryFace, PeopleFace, SHEET_ROW } from "../bot-access/ShareControls";
import { shareChoices, shareConversation, sharingOf, type Sharing } from "../conversation-share/conversation-share";
import { RoundCheck } from "./BotChoices";
import { FIELD, PAGE_SIDE, ROW_LINE } from "./look";
import { Sheet } from "./Sheet";
import { FailedLine, failureOf, type Failure } from "./TeamPageRow";

const FIT = 8, WAIT_MS = 400;

export function ShareConversationSheet({ bot, threadId, onClose }: { bot: Bot; threadId: string; onClose: () => void }) {
  const team = useTeamPeople();
  const offers = shareChoices(bot, bot.tasks?.find((task) => task.threadId === threadId), true);
  const [read, setRead] = useState<Sharing["people"] | null>(null), people = read ?? [];
  const [chosen, setChosen] = useState<"team" | { email: string } | null>(offers.person ? null : "team");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!offers.person) return;
    let live = true;
    const again = () => { setFailure(null); setTries((count) => count + 1); };
    void sharingOf({ botId: bot.id, threadId }).then((answer) => { if (live) setRead(answer.people); }, (cause) => { if (live) setFailure(failureOf(cause, t("share.loadFailed"), again)); });
    return () => { live = false; };
  }, [offers.person, bot.id, threadId, tries]);

  const share = () => {
    if (!chosen) return;
    setBusy(true);
    setFailure(null);
    void shareConversation({ botId: bot.id, threadId }, chosen).then(onClose, (cause: unknown) => { setBusy(false); setFailure(failureOf(cause, t("share.failed"), share)); });
  };
  const choose = (next: NonNullable<typeof chosen>) => { setFailure(null); setChosen(next); };
  const wanted = query.trim().toLocaleLowerCase();
  const found = people.filter((person) => [person.name, person.email].some((words) => words.toLocaleLowerCase().includes(wanted)));
  const twin = (person: { email: string; name: string }) => people.some((other) => other.email !== person.email && other.name === person.name);
  const ready = useReady(!offers.person || read !== null || failure !== null, WAIT_MS);

  return ready && (
    <Sheet title={t("teamChat.share")} onClose={onClose} data={{ "data-share-conversation": threadId }}
      action={{ label: t("botAccess.share"), disabled: busy || !chosen, onPress: share }}>
      {people.length > FIT && <input type="search" value={query} placeholder={t("teamChat.share.search")} aria-label={t("teamChat.share.search")} autoComplete="off"
        onChange={(event) => setQuery(event.target.value)} className={cn(FIELD, "mb-2")} />}
      <div role="radiogroup" aria-label={t("teamChat.share")} className="settings-scroll flex max-h-66 flex-col overflow-y-auto overscroll-contain">
        {offers.team && !wanted && <Choice value="team" face={<PeopleFace />} name={t("teamChat.share.everyone", { bot: bot.name })} chosen={chosen === "team"} onChoose={() => choose("team")} />}
        {found.map((person) => (
          <Choice key={person.email} value={person.email} name={person.name} line={twin(person) ? person.email : undefined}
            face={<EntryFace size={36} person={team?.people.find((one) => one.email === person.email) ?? { ...person, role: "member" }} />}
            chosen={chosen !== null && chosen !== "team" && chosen.email === person.email} onChoose={() => choose({ email: person.email })} />
        ))}
      </div>
      {failure ? <FailedLine failure={failure} className="mt-4" /> : <p className="mt-4 text-pretty px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("teamChat.share.line")}</p>}
    </Sheet>
  );
}

function Choice({ value, face, name, line, chosen, onChoose }: { value: string; face: ReactNode; name: string; line?: string; chosen: boolean; onChoose: () => void }) {
  return (
    <label data-share-with={value} className={cn(SHEET_ROW, "relative h-auto min-h-12 w-full cursor-pointer rounded-xl py-1 pe-[9px] hover:bg-ink/[0.045] has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-focus")}>
      <input type="radio" name="share-conversation" value={value} checked={chosen} onChange={onChoose} className="sr-only" />
      {face}
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" className={cn("text-pretty break-words text-[15px] leading-5 text-ink", PAGE_SIDE)}>{name}</span>
        {line && <span className={ROW_LINE}>{line}</span>}
      </span>
      <RoundCheck checked={chosen} />
    </label>
  );
}
