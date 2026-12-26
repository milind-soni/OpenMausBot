import { useEffect, useMemo, useRef } from "react";
import { ChevronRight, Lock } from "lucide-react";
import { WindowDragStrip } from "@/components/DesktopCapabilities";
import { PRIMARY, QUIET } from "@/components/cloud-welcome/parts";
import { PersonFace } from "@/components/TeamOwner";
import { markTeamPrivateChatsLineSaid } from "@/components/TeamPrivateChatsLine";
import { BotAvatar } from "@/components/Avatar";
import { departmentsForEmail } from "@/lib/department-people";
import { t } from "@/lib/i18n";
import { finishTeamWelcome, markTeamWelcomeShown, teamWelcomeView, WELCOME_USE_MS } from "@/lib/team-welcome";
import { useShowThreads } from "@/lib/thread-preferences";
import { buildMyWorkQueue } from "@/lib/team-work-queue";
import { openInboxWork } from "@/state/inbox";
import { useRoomWork, useWorkStatuses } from "./room-feed/use-room-work";
import { api, openBot, openThread } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";

export function TeamWelcome({ team, invitedBy }: { team: { id: string; name: string }; invitedBy: string | null }) {
  const { bots, groups, config, departmentMeta } = useStoreSelector(
    (state) => ({ bots: state.bots, groups: state.groups, config: state.config, departmentMeta: state.departmentMeta }),
    sameFields,
  );
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const people = useTeamPeople();
  const myEmail = people?.people.find((person) => person.you)?.email;
  const myDepartments = useMemo(() => departmentsForEmail(departmentMeta, myEmail), [departmentMeta, myEmail]);
  const view = teamWelcomeView({ invitedBy, people: people?.people ?? [], bots });
  const board = useRoomWork("*");
  const work = useWorkStatuses(board, bots);
  const assignment = useMemo(() => buildMyWorkQueue({ bots: [], groups, pendingQueued: {}, viewer: people?.me, work })
    .find(item => item.reason === "assigned"), [groups, people?.me, work]);
  const action = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    action.current?.focus({ preventScroll: true });
    markTeamPrivateChatsLineSaid(team.id);
    markTeamWelcomeShown();
  }, [team.id]);
  // Reading this page is using the team, as any screen is: while it is in front of them, the session hears from them.
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === "visible") void api("/api/me", { timeoutMs: 10_000, background: true }).catch(() => {}); }, WELCOME_USE_MS);
    return () => clearInterval(timer);
  }, []);
  const done = () => { void finishTeamWelcome(team.id); };
  const start = () => {
    done();
    dispatch({ type: "showChat" });
    if (assignment?.entry.kind === "group") {
      const { threadId } = assignment.entry.task;
      if (board.byThread.get(threadId)?.handoff) {
        openInboxWork({ threadId });
        return;
      }
      openThread(dispatch, { botId: assignment.entry.groupId, threadId: assignment.entry.task.threadId }, { groups, bots, config }, showThreads);
      return;
    }
    const bot = bots.find((candidate) => candidate.id === view.first?.id);
    if (bot) openBot(dispatch, bot, showThreads);
  };
  const message = (peer: string) => {
    done();
    dispatch({ type: "showDirect", peer });
  };
  const inviter = view.inviter ? view.inviter.name.trim() || view.inviter.email : null;
  return <main data-team-welcome className="relative flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-app">
    <WindowDragStrip />
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-5 px-5 pb-8 pt-10 max-md:pt-14">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-[22px] font-semibold tracking-[-0.015em] text-ink [text-wrap:balance]">{t("teamWelcome.title", { team: team.name })}</h1>
        <p data-team-welcome-invited className="text-[14px] leading-relaxed text-ink-secondary">
          {inviter ? t("teamWelcome.invited", { person: inviter, team: team.name }) : t("teamWelcome.invitedNobody", { team: team.name })}
        </p>
        {myDepartments.length > 0 && (
          <div data-team-welcome-departments className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="me-0.5 text-[13px] text-ink-secondary">{t("teamWelcome.departments")}</span>
            {myDepartments.map((department) => (
              <span key={department} className="ui-chip border border-hairline text-ink">{department}</span>
            ))}
          </div>
        )}
      </header>
      {view.people.length > 0 && <section aria-labelledby="team-welcome-people" className="flex flex-col gap-2">
        <h2 id="team-welcome-people" className="text-[13px] font-medium text-ink-secondary">{people?.directMessages ? t("teamWelcome.message") : t("teamWelcome.people", { team: team.name })}</h2>
        <ul className="flex flex-wrap gap-x-4 gap-y-2">
          {view.people.map(person => {
            const name = person.name.trim() || person.email;
            const face = <><PersonFace person={{ ...person, name }} size={24} /><span className="truncate">{name}</span></>;
            return <li key={person.email} data-team-welcome-person={person.email} className="flex min-w-0 items-center gap-2 text-[14px] text-ink">
              {people?.directMessages ? <button type="button" onClick={() => message(person.email)} title={person.email}
                aria-label={t("direct.start", { name })} className="flex min-h-10 min-w-0 items-center gap-2 rounded-lg pe-2 hover:bg-raised max-md:min-h-11">
                {face}
              </button> : face}
            </li>;
          })}
          {view.morePeople > 0 && <li className="text-[14px] text-ink-secondary">{t("teamWelcome.more", { count: view.morePeople })}</li>}
        </ul>
      </section>}
      <section aria-labelledby="team-welcome-bots" className="flex flex-col gap-2">
        <h2 id="team-welcome-bots" className="text-[13px] font-medium text-ink-secondary">{t("teamWelcome.bots")}</h2>
        {view.bots.length ? <ul className="flex flex-col gap-2">
          {view.bots.map((bot) => {
            const full = bots.find((candidate) => candidate.id === bot.id);
            return <li key={bot.id} data-team-welcome-bot={bot.id} className="min-w-0">
              <button type="button" disabled={!full} onClick={() => {
                if (full) { done(); openBot(dispatch, full, showThreads); }
              }} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-2 py-2 text-start hover:bg-raised">
                {full && <BotAvatar bot={full} size={28} />}
                <span className="min-w-0 flex-1"><span className="block truncate text-[14px] font-medium text-ink">{bot.name}</span>
                  {bot.line && <span className="block truncate text-[13px] text-ink-secondary">{bot.line}</span>}</span>
                <ChevronRight size={15} className="shrink-0 text-ink-secondary rtl:rotate-180" />
              </button>
            </li>;
          })}
          {view.moreBots > 0 && <li className="text-[13px] text-ink-secondary">{t("teamWelcome.moreBots", { count: view.moreBots })}</li>}
        </ul> : <p className="text-[14px] text-ink-secondary">{t("teamWelcome.noBots", { team: team.name })}</p>}
      </section>
      <p data-team-private-chats className="flex items-start gap-2 text-[13px] leading-relaxed text-ink-secondary">
        <Lock size={14} aria-hidden="true" className="mt-0.5 shrink-0" />{people?.directMessages ? t("teamWelcome.audience") : t("team.privateChats", { team: team.name })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {assignment ? <button data-welcome-start ref={action} type="button" className={`${PRIMARY} max-w-full truncate`} onClick={start}>
          {t("teamWelcome.openWork", { title: assignment.title })}
        </button> : view.first ? <button data-welcome-start ref={action} type="button" className={PRIMARY} onClick={start}>{t("teamWelcome.start", { bot: view.first.name })}</button>
          : <button data-welcome-start ref={action} type="button" className={PRIMARY} onClick={done}>{t("teamWelcome.look")}</button>}
        {(assignment || view.first) && <button type="button" className={QUIET} onClick={done}>{t("teamWelcome.later")}</button>}
      </div>
    </div>
  </main>;
}
