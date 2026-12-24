import { use } from "react";
import { LogIn } from "lucide-react";
import { PageViewerContext, cloudSignInState, seesCloudSignIn } from "@/lib/cloud-sign-in";
import { openEngineSettings } from "@/lib/engine-focus";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

const pill = "rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink hover:bg-raised";

/** Above the message box on a Cloud, while the open bot's AI is signed out there: the AI's live status shows it and takes
 * it away, so nothing is saved and nothing dismisses it. */
export function CloudSignInLine({ bot }: { bot: Pick<Bot, "id" | "name" | "modelSelection"> }) {
  const viewer = use(PageViewerContext);
  const dispatch = useStoreDispatch();
  const engine = useStoreSelector((state) => state.instances.find((instance) => instance.instanceId === bot.modelSelection?.instanceId));
  if (!seesCloudSignIn(viewer) || isPlaceId(bot.id) || !engine || cloudSignInState(engine) !== "signed-out") return null;
  const name = engine.displayName;
  return (
    <div className="pointer-events-none mx-5 mb-2 flex justify-center">
      <div role="status" data-cloud-sign-in-line="" className="pointer-events-auto flex w-fit max-w-[560px] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
        <span className="flex min-w-0 items-start gap-2">
          <LogIn size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{viewer?.teamName ? t("chat.cloudSignIn.lineTeam", { name, bot: bot.name, team: viewer.teamName }) : t("chat.cloudSignIn.line", { name, bot: bot.name })}</span>
        </span>
        <button type="button" className={pill} onClick={() => dispatch(openEngineSettings(engine.instanceId))}>
          {t("chat.cloudSignIn.button", { name })}
        </button>
      </div>
    </div>
  );
}
