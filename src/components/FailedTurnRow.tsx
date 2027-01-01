import { use, type ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { useTeamShell } from "@/lib/team-shell";
import type { InstanceInfo, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { EngineSetup } from "./EngineSetup";
import { CHATGPT_USAGE_URL, ManageUsageLink } from "./ChatGptPlanStatus";
import { CODEX_USAGE_URL, codexUsageLimitReached } from "../../shared/codex-usage-limit";
import { ClaudeUpdatePrompt } from "./ClaudeUpdatePrompt";
import { MacCuaRecoveryActions } from "./MacCuaRecoveryActions";
import { macCuaPermissionMessage, missingMacCuaPermissions } from "@/lib/mac-cua-permissions";
import { claudeUpdateTarget, failedTurnCause, failedTurnNotice, signedOutEngine, usageLimitRow } from "@/lib/failed-turn";
import { isPlaceId } from "@/lib/place-chat";
import { cloudSignInRow } from "../../shared/sign-in-notice";
import { CLOUD_PLACE, placeKeyOf } from "../../shared/place-ids";
import { openPlacedBotThere, placedWords } from "@/lib/place-chat";
import { openEngineSettings } from "@/lib/engine-focus";
import { cloudSignInState, PageViewerContext } from "@/lib/cloud-sign-in";
import { plainErrorLine } from "@/lib/plain-error";
import { openPlaceAction, placeRowViewFor, usePlaceSeat, worksOnSimpleLabel } from "@/lib/place-view";
import type { PlaceRow } from "../../shared/place-view";
import { trialCreditKind, type TrialCreditRefusal } from "../../shared/trial-credit";
import { TrialCreditNotice } from "./TrialCreditNotice";
import { PartlyDoneRow } from "./PartlyDoneRow";
import { TeamNote } from "./team/TeamNote";
import type { LocaleKey } from "@/locales";
import { isProviderSafetyBlock, PROVIDER_SAFETY_HELP_URL } from "../../shared/provider-safety";
import { THIS_COMPUTER_NOT_READY } from "../../shared/your-computer";
import { useLimitResetContinue, usePastLimitNotice } from "./EngineUsage";
import { useFailedTurnFix } from "./FailedTurnFix";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function ErrorRow({
  message,
  headline: plainHeadline,
  onRetry,
  action, control, quiet, calm,
  setupInstance,
  claudeUpdateInstance,
}: {
  message: string;
  headline?: string;
  onRetry?: () => void;
  action?: { label: string; onClick: () => void } | null; /** a setting's own control that fixes this failure, below the row's action */ control?: ReactNode; /** a later message came after this failure: it is history, so it reads as a note, not an alarm */ quiet?: boolean;
  /** an AI's usage limit, which waiting or another AI gets past: it reads as a note while it is still the current failure */
  calm?: boolean;
  setupInstance?: InstanceInfo;
  claudeUpdateInstance?: InstanceInfo;
}) {
  const { capabilities, ready } = useDesktopCapabilities();
  const failedPermissions = missingMacCuaPermissions(message);
  const currentPermissions = missingMacCuaPermissions(capabilities.localComputer.message);
  const macCuaReason = ready && capabilities.host.platform === "darwin" &&
    capabilities.localComputer.available === false && capabilities.localComputer.reasonCode !== "remote-server" &&
    message.startsWith(THIS_COMPUTER_NOT_READY) &&
    failedPermissions.length > 0 && failedPermissions.join(",") === currentPermissions.join(",")
    ? macCuaPermissionMessage(currentPermissions)
    : null;
  const headline = macCuaReason ?? plainHeadline ?? message;
  const usageUrl = action ? null : message.includes("subscription_sharing_usage_limit_exceeded") ? CHATGPT_USAGE_URL : codexUsageLimitReached(message) ? CODEX_USAGE_URL : null;
  const details = <>
    {headline !== message && <details className="mt-2 text-[12px] text-ink-secondary"><summary className="cursor-pointer">{macCuaReason ? t("computer.mac.permission.driverDetail") : t("chat.error.details")}</summary><p className="mt-1 break-words">{message}</p></details>}
    {macCuaReason &&
      <MacCuaRecoveryActions reason={message} />}
  </>;
  const help = usageUrl ? (
    <ManageUsageLink href={usageUrl} className="ui-button ui-button-md mt-2 border-transparent bg-ink text-app hover:brightness-110" />
  ) : claudeUpdateInstance ? (
    <ClaudeUpdatePrompt instance={claudeUpdateInstance} onRetry={onRetry} />
  ) : isProviderSafetyBlock(message) ? (
    <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
      {t("chat.providerSafety.guidance")}{" "}
      <a href={PROVIDER_SAFETY_HELP_URL} target="_blank" rel="noreferrer" className="underline">{t("chat.providerSafety.about")}</a>
    </p>
  ) : setupInstance &&
  !(setupInstance.snapshot.state === "available" && setupInstance.snapshot.authenticated !== false) ? (
    <EngineSetup instance={setupInstance} className="mt-2 text-ink-secondary" />
  ) : null;
  const row = { "data-error-row": quiet ? "past" : "current", "data-limit-row": calm ? "" : undefined };
  if (useTeamShell()) {
    const press = help ? null : action !== undefined ? action && { label: action.label, onPress: action.onClick } : onRetry && { label: t("chat.retry"), onPress: onRetry };
    return <TeamNote {...row} tone={quiet || calm ? "quiet" : "failed"} words={headline} action={press}>{(headline !== message || help || control) && <>{details}{help}{control}</>}</TeamNote>;
  }
  const grey = quiet || calm;
  const button = cn("ui-button ui-button-md mt-1.5 rounded-full", !grey && "border-danger/30 bg-transparent text-danger hover:bg-danger/15");
  return (
    <div className="flex justify-start">
      <div {...row} className={cn("w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-xl border px-3.5 py-2.5 text-[14px]", grey ? "border-hairline/40 bg-panel text-ink-secondary" : "border-danger/30 bg-danger/10 text-danger")}>
        <div className="flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{headline}</span>
        </div>
        {details}
        {help ?? (action !== undefined ? (
          action && (
            <button type="button" onClick={action.onClick} className={button}>{action.label}</button>
          )
        ) : (
          onRetry && (
            <button onClick={onRetry} className={button}><RefreshCw size={12} /> {t("chat.retry")}</button>
          )
        ))}{control}
      </div>
    </div>
  );
}

function PlaceFailedRow({ place, botId, threadId, onRetry, quiet }: {
  place: PlaceRow;
  botId: string;
  threadId?: string;
  onRetry?: () => void; quiet?: boolean;
}) {
  const dispatch = useStoreDispatch(), config = useStoreSelector((state) => state.config);
  const { capabilities } = useDesktopCapabilities();
  const seat = usePlaceSeat(config, capabilities);
  const computer = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId)?.computer);
  const view = placeRowViewFor(place, seat, worksOnSimpleLabel(computer, capabilities.host.platform));
  const id = view.action?.id;
  const onClick = !id ? undefined
    : id === "try-again" ? onRetry
    : () => { openPlaceAction(id, { botId, threadId }, dispatch); };
  return <ErrorRow message={view.line} quiet={quiet} action={view.action && onClick ? { label: view.action.label, onClick } : null} />;
}

const TRIAL_CREDIT_LINE: Record<"paused" | "too_low", LocaleKey> = { paused: "engines.trialCreditPaused", too_low: "engines.trialCreditTooLow" };
/** `words`: what a plan's refusal says itself, with its renewal date. */
function TrialCreditFailedRow({ kind, words, onRetry }: { kind: TrialCreditRefusal; words?: string; onRetry?: () => void }) {
  const dispatch = useStoreDispatch();
  if (kind === "used_up" || kind === "ended") return <TrialCreditNotice kind={kind} words={words} />;
  if (kind === "paused") return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} onRetry={onRetry} />;
  return <ErrorRow message={words ?? t(TRIAL_CREDIT_LINE[kind])} action={{ label: t("chat.error.connectOwnAi"), onClick: () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) }} />;
}

/** A Cloud's AI that wants a sign-in there: the sign-in itself when the AI's status says it is signed out, a way to it
 * while the status is not known yet, and Retry once it is signed in. */
function CloudSignInRow({ tool, kind, engine, text, onRetry, quiet }: { tool: NonNullable<Message["tool"]>; kind: "plain" | "resends"; engine: InstanceInfo | undefined; text: string; onRetry?: () => void; quiet?: boolean }) {
  const dispatch = useStoreDispatch();
  const name = typeof tool.nameParams?.name === "string" ? tool.nameParams.name : engine?.displayName ?? "";
  const team = typeof tool.nameParams?.team === "string" ? tool.nameParams.team : null;
  const state = cloudSignInState(engine);
  const signIn = { label: t("chat.notice.signIn"), onClick: () => dispatch(engine ? openEngineSettings(engine.instanceId) : { type: "toggleAppSettings", open: true, section: "engines" }) };
  // A row a later message came after is history: whatever it once said about sending again may no longer hold.
  const short = team ? t("chat.notice.teamCloudNotSignedIn", { name, team }) : t("chat.notice.cloudNotSignedIn", { name });
  const below = team ? t("chat.error.teamCloudSignInBelow", { name, team }) : t("chat.error.cloudSignInBelow", { name });
  const headline = quiet ? short : kind === "plain" && state !== "signed-in" ? below : text;
  // Signed in: Retry, even where the Cloud said it sends the message again, in case it has not yet.
  return <ErrorRow message={headline} quiet={quiet}
    onRetry={state === "signed-in" ? onRetry : undefined}
    action={state === "unknown" ? signIn : undefined}
    setupInstance={state === "signed-out" ? engine : undefined} />;
}

/** A bot open in place here: its AI and its sign-in are its own place's, so the row points there, never at this computer's own. */
function PlacedSignInRow({ tool, botId, text, quiet }: { tool: NonNullable<Message["tool"]>; botId: string; text: string; quiet?: boolean }) {
  const myCloud = placeKeyOf(botId) === CLOUD_PLACE;
  const label = myCloud ? t("chat.error.openOnMyCloud") : placedWords(botId, "openThere");
  const name = tool.nameParams?.name;
  const headline = myCloud && cloudSignInRow(tool) && typeof name === "string" ? t("chat.notice.cloudNotSignedIn", { name }) : plainErrorLine(text);
  return <ErrorRow message={text} headline={headline} quiet={quiet} action={{ label, onClick: () => openPlacedBotThere(botId) }} calm={usageLimitRow(tool)} />;
}

/** What a team's member reads of an AI only an admin can connect; null for whoever can do it themselves. */
function useForAdmin(botId: string | undefined, engine: InstanceInfo | undefined): string | null {
  const member = use(PageViewerContext)?.teamRole === "member";
  const bot = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId)?.name);
  return member && !engine?.ownSignIn ? t("room.feed.aiSignedOut", { bot: bot ?? t("room.aBot") }) : null;
}

export function FailedTurnRow({ tool, engine, onRetry, botId, threadId, messageAt, quiet }: { tool: NonNullable<Message["tool"]>; engine: InstanceInfo | undefined; onRetry?: () => void; quiet?: boolean; botId?: string; threadId?: string; messageAt?: number }) {
  const resume = useLimitResetContinue(botId, threadId, tool.limitResetsAt), fix = useFailedTurnFix(tool, botId, threadId);
  const past = usePastLimitNotice(tool, messageAt), forAdmin = useForAdmin(botId, engine);
  const needsAdmin = forAdmin && <ErrorRow message={forAdmin} action={null} quiet={quiet} calm />;
  if (tool.place && botId) return <PlaceFailedRow place={tool.place} botId={botId} threadId={threadId} onRetry={onRetry} quiet={quiet} />;
  const words = failedTurnCause(tool.name) ?? "", trial = trialCreditKind(words), credit = trial ?? tool.trialCredit;
  if (credit) return ((credit === "used_up" || credit === "ended") && needsAdmin) || <TrialCreditFailedRow kind={credit} words={trial ? undefined : words} onRetry={onRetry} />;
  const { cause, notice } = failedTurnNotice(tool);
  if (tool.partial) return <PartlyDoneRow cause={notice ?? cause} onRetry={onRetry} />;
  if (past) return past;
  if (botId && isPlaceId(botId) && tool.setup) return <PlacedSignInRow tool={tool} botId={botId} text={notice ?? cause} quiet={quiet} />;
  const cloud = cloudSignInRow(tool);
  if (cloud) return (cloudSignInState(engine) !== "signed-in" && needsAdmin) || <CloudSignInRow tool={tool} kind={cloud} engine={engine} text={notice ?? cause} onRetry={onRetry} quiet={quiet} />;
  const signedOut = signedOutEngine(tool, engine);
  return (
    <ErrorRow
      message={[notice ?? cause, fix.more].filter(Boolean).join(" ")}
      headline={signedOut ? t("chat.error.signedOut", { name: signedOut.displayName }) : notice ?? plainErrorLine(cause)}
      onRetry={onRetry} quiet={quiet} calm={fix.calm || usageLimitRow(tool)}
      action={resume ?? fix.action} control={fix.control}
      setupInstance={tool.setup ? engine : undefined}
      claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
    />
  );
}
