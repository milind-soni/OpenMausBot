import { use, useState } from "react";
import { Sparkles } from "lucide-react";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { openEngineSettings } from "@/lib/engine-focus";
import { engineDisplayName } from "@/lib/engine-name";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { approvalModeFor, modelSwitchNeedsAsk } from "../../shared/approval-mode";
import { rankAis } from "../../shared/ai-ranking";
import { engineReady } from "./EngineLibrary";
import { offersSignIn } from "./EngineSetup";
import { IntroConnectAi } from "./HelperSetup";
import { aiModel, aiRuns } from "./onboarding/welcome-ai";
import { isOnboardingCard, shouldHideOnboardingCard } from "./OptionCard";

const pill = "rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink hover:bg-raised";

/** The best other AI this bot could answer with as it is, for the person to choose. */
function readyInstead(instances: readonly InstanceInfo[], bot: Pick<Bot, "approvalMode" | "autoApprove">): InstanceInfo | undefined {
  return rankAis(instances.filter((instance) => aiRuns(instance) && !instance.policy && instance.aiTest !== "failed"
    && !modelSwitchNeedsAsk(approvalModeFor(bot), undefined, instance.driverKind)))[0];
}

/** Above the message box on the person's own computer, while the open bot has no AI to answer with: the server gives it
 * one as soon as one works, which takes the line away, so nothing is saved and nothing dismisses it. A new bot never
 * moves off the AI saved for new bots by itself: while that one can't run, the line names it and offers it again, or
 * another that is ready. MausBot's unanswered intro offers to connect one itself, but never another in its place. */
export function NoAiLine({ bot, messages }: { bot: Pick<Bot, "id" | "name" | "modelSelection" | "approvalMode" | "autoApprove">; messages: Message[] }) {
  const viewer = use(PageViewerContext);
  const dispatch = useStoreDispatch();
  const instances = useStoreSelector((state) => state.instances);
  const savedId = useStoreSelector((state) => state.config?.newBots?.instanceId);
  const [connecting, setConnecting] = useState(false);
  const saved = instances.find((instance) => instance.instanceId === savedId && !instance.snapshot.busy && (instance.policy || !engineReady(instance)));
  const other = saved && readyInstead(instances, bot);
  const model = other && aiModel(other);
  const introAsks = !other && messages.some((message) => isOnboardingCard(message) && !shouldHideOnboardingCard(message, messages));
  const missing = Boolean(viewer?.canSave && !viewer.hosted && !viewer.cloudHome && instances.length && !bot.modelSelection?.instanceId) && !isPlaceId(bot.id) && !introAsks;
  const signIn = saved && !saved.managed && offersSignIn(saved);
  const name = saved && engineDisplayName(saved);
  return (
    <>
      {missing && (
        <div className="pointer-events-none mx-5 mb-2 flex justify-center">
          <div role="status" data-no-ai-line="" className="pointer-events-auto flex w-fit max-w-[560px] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
            <span className="flex min-w-0 items-start gap-2">
              <Sparkles size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                {name ? t(signIn ? "server.noAi.defaultSignedOut" : "server.noAi.defaultNotReady", { bot: bot.name, name }) : t("chat.noAi.line", { bot: bot.name })}
              </span>
            </span>
            {saved && name && <button type="button" className={pill} onClick={() => dispatch(openEngineSettings(saved.instanceId))}>
              {t(signIn ? "chat.cloudSignIn.button" : "onboarding.meet.setUp", { name })}
            </button>}
            {other && model
              ? <button type="button" className={pill} onClick={() => {
                  dispatch({ type: "setModel", botId: bot.id, selection: { instanceId: other.instanceId, model } });
                  dispatch({ type: "notice", notice: null }); // a refused Send said the bot has no AI
                }}>
                  {t("chat.noAi.useOther", { bot: bot.name, name: engineDisplayName(other) })}
                </button>
              : <button type="button" className={pill} onClick={() => setConnecting(true)}>{t("onboarding.meet.connectAi")}</button>}
          </div>
        </div>
      )}
      {connecting && <IntroConnectAi onClose={() => setConnecting(false)} />}
    </>
  );
}
