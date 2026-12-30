import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { RESULTS_JUST_ME } from "../../../shared/routines";
import { draftSchedule, whenDraft } from "@/lib/team-automations";
import { api, openBotThread, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { ownChatOf, rememberOwnChat, teamChats } from "@/state/team-chats";
import { schedulableBots, useTeamPeople } from "@/state/team-people";
import { useShowThreads } from "@/lib/thread-preferences";
import { defaultBot } from "../automations/NewAutomation";
import { RoutineAudience } from "../routines/ResultsDestination";
import { Select } from "../Select";
import { suggestedName } from "../WebhookTrigger";
import { AUDIENCE, Field, Problem } from "./AutomationSheet";
import { untouchedChief } from "./list";
import { Sheet } from "./Sheet";
import { failureOf } from "./TeamPageRow";
import { PICK, TEXTAREA, WhenFields } from "./WhenFields";

/** The person's own conversation with a bot, made when they have none, so what they ask is never read by the team. Until
 * the session has said which conversations are theirs, it is refused rather than sent where others read. */
async function ownConversation(dispatch: ReturnType<typeof useStoreRef>["dispatch"], bot: Bot): Promise<string> {
  const team = teamChats(), own = team && ownChatOf(bot, team);
  if (own) return own;
  const made = team && await api<{ bot?: Bot; task?: { threadId?: string } }>(`/api/bots/${bot.id}/tasks`, { method: "POST", body: "{}" });
  if (!made?.task?.threadId) throw new Error(t("teamFiles.error.failed"));
  rememberOwnChat(team!.teamId, made.task.threadId);
  if (made.bot) dispatch({ type: "taskSwitched", bot: made.bot });
  return made.task.threadId;
}

/** Say what should happen and the bot sets it up in your own chat with it, or pick the time here. */
export function NewAutomationSheet({ onClose }: { onClose: () => void }) {
  const store = useStoreRef(), { dispatch } = store;
  const showThreads = useShowThreads();
  const people = useTeamPeople();
  const team = useStoreSelector((state) => state.config?.team);
  const bots = schedulableBots(useStoreSelector((state) => state.bots), people).filter((one) => !untouchedChief(one));
  const [botId, setBotId] = useState(() => defaultBot(bots, store.state().selectedId)?.id ?? "");
  const [text, setText] = useState("");
  const [byHand, setByHand] = useState(false);
  const [draft, setDraft] = useState(() => whenDraft(undefined));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { field.current?.focus(); }, [byHand]);
  const bot = bots.find((one) => one.id === botId), said = text.trim();
  const schedule = draftSchedule(draft, undefined), resultsThreadId = bot?.defaultBot?.person ? null : RESULTS_JUST_ME;

  const ask = async (to: Bot) => {
    const threadId = await ownConversation(dispatch, to);
    openBotThread(dispatch, store.state().bots.find((one) => one.id === to.id) ?? to, threadId, showThreads);
    dispatch({ type: "send", botId: to.id, text: said, threadId });
  };
  const make = async (to: Bot) => {
    const { routine } = await api("/api/routines", { method: "POST", body: JSON.stringify({
      name: suggestedName(said, to), prompt: said, target: "bot", botId: to.id, enabled: true, schedule, resultsThreadId, ...(draft.repeat === "once" ? {} : { sameConversation: true }),
    }) });
    dispatch({ type: "routinePatched", routine });
  };
  const go = () => {
    if (!bot) return;
    setBusy(true);
    setProblem("");
    void (byHand ? make(bot) : ask(bot)).then(onClose, (cause: unknown) => { setBusy(false); setProblem(failureOf(cause, t("teamFiles.error.failed"), go).text); });
  };
  return (
    <Sheet title={t("automations.editor.new")} onClose={onClose} data={{ "data-new-automation": byHand ? "form" : "ask" }}
      action={{ label: t("automations.newBox.send"), onPress: go, disabled: busy || !said || !bot || (byHand && !schedule) }}>
      <div className="flex flex-col gap-5">
        {!byHand && !text && <p className="text-[13px] text-ink-secondary">{t("repeat.fromAnswer")}</p>}
        <Field label={t(byHand ? "automations.editor.app.what" : "automations.newBox.title")}>
          <textarea ref={field} dir="auto" rows={3} value={text} placeholder={byHand ? undefined : t("automations.newBox.placeholder")} onChange={(event) => setText(event.target.value)} className={TEXTAREA}
            onKeyDown={(event) => { if (!byHand && event.key === "Enter" && !event.shiftKey && !imeComposing(event.nativeEvent)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
        </Field>
        {byHand && <WhenFields draft={draft} onChange={setDraft} />}
        {bots.length > 1 && <div>
          <Field label={t("automations.newBox.bot")}>
            <Select aria-label={t("automations.newBox.bot")} className={PICK} value={botId} onChange={(event) => setBotId(event.target.value)}>
              {bots.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
            </Select>
          </Field>
        </div>}
        {!bots.length && <Problem>{t("automations.newBox.noBots")}</Problem>}
        {byHand && bot && <RoutineAudience team={team} bot={bot} value={resultsThreadId} className={AUDIENCE} />}
        <Problem>{byHand && !schedule ? t("teamAutomations.past") : problem}</Problem>
        {!byHand && <button type="button" onClick={() => setByHand(true)} className="ms-1 self-start rounded px-1 text-[15px] leading-5 text-ink-secondary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">{t("automations.newBox.yourself")}</button>}
      </div>
    </Sheet>
  );
}
