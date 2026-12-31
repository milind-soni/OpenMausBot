import { use, useState } from "react";
import { Sparkles } from "lucide-react";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot, Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { IntroConnectAi } from "./HelperSetup";
import { isOnboardingCard, shouldHideOnboardingCard } from "./OptionCard";

const pill = "rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink hover:bg-raised";

/** Above the message box on the person's own computer, while the open bot has no AI to answer with: the server gives it
 * one as soon as one works, which takes the line away, so nothing is saved and nothing dismisses it. MausBot's unanswered
 * intro offers the same itself. */
export function NoAiLine({ bot, messages }: { bot: Pick<Bot, "id" | "name" | "modelSelection">; messages: Message[] }) {
  const viewer = use(PageViewerContext);
  const known = useStoreSelector((state) => state.instances.length > 0);
  const [connecting, setConnecting] = useState(false);
  const missing = Boolean(viewer?.canSave && !viewer.hosted && !viewer.cloudHome && known && !bot.modelSelection?.instanceId) && !isPlaceId(bot.id)
    && !messages.some((message) => isOnboardingCard(message) && !shouldHideOnboardingCard(message, messages));
  return (
    <>
      {missing && (
        <div className="pointer-events-none mx-5 mb-2 flex justify-center">
          <div role="status" data-no-ai-line="" className="pointer-events-auto flex w-fit max-w-[560px] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
            <span className="flex min-w-0 items-start gap-2">
              <Sparkles size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{t("chat.noAi.line", { bot: bot.name })}</span>
            </span>
            <button type="button" className={pill} onClick={() => setConnecting(true)}>{t("onboarding.meet.connectAi")}</button>
          </div>
        </div>
      )}
      {connecting && <IntroConnectAi onClose={() => setConnecting(false)} />}
    </>
  );
}
