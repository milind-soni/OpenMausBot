import { Cloud, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { track } from "@/lib/analytics";
import { rememberCloudPopupHere } from "@/lib/cloud-popup";
import { canSuggest, completedRoutine, resultRunId, suggestionNotice, type CloudSuggestion } from "@/lib/cloud-suggestion";
import { promotionsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { CLOUD_OFFER_NOTICE, dismissNotice } from "@/lib/notices";
import type { Message } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useCloudOffered } from "./automations/cloud-offered";
import { useCloudPlan } from "./ProIntroduction";

export function ResultSuggestion({ botId, message }: { botId: string; message: Message }) {
  const runId = resultRunId(message);
  return runId ? <Completed key={runId} botId={botId} runId={runId} /> : null;
}

function Completed({ botId, runId }: { botId: string; runId: string }) {
  const facts = useStoreSelector(s => ({ routineRuns: s.routineRuns, routines: s.routines, bots: s.bots }), sameFields);
  const routineId = useMemo(() => completedRoutine(facts, botId, runId, Date.now()), [facts, botId, runId]);
  if (!routineId) return null;
  return <Suggestion cue={{ kind: "chat_result", botId, routineId }} />;
}

export function PairedSuggestion() {
  return <Suggestion cue={{ kind: "phone_paired" }} />;
}

function Suggestion({ cue }: { cue: CloudSuggestion }) {
  const config = useStoreSelector(s => s.config);
  const [eligible] = useState(() => {
    if (!config || config.team || config.cloudHome || !promotionsEnabled(config)) return false;
    const desktop = window.ogb;
    if (!desktop?.cloudAccount || desktop.remoteClient?.active || !desktop.desktopNotices) return false;
    if (cue.kind === "chat_result" && (!desktop.cloudSendPage?.botMoveState || !desktop.cloudSendPage.moveBots)) return false;
    return canSuggest(config.onboarding, cue.kind, Date.now());
  });
  return eligible ? <VisibleSuggestion cue={cue} /> : null;
}

function observeVisible(node: HTMLElement, threshold: number, visible: () => void) {
  let inView = false;
  function check() {
    if (inView && !document.hidden) {
      disconnect();
      visible();
    }
  }
  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting && entry.intersectionRatio >= threshold;
    check();
  }, { threshold });
  function disconnect() {
    inView = false;
    observer.disconnect();
    document.removeEventListener("visibilitychange", check);
  }
  document.addEventListener("visibilitychange", check);
  observer.observe(node);
  return disconnect;
}

function VisibleSuggestion({ cue }: { cue: CloudSuggestion }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"waiting" | "visible" | "done">("waiting");
  useEffect(() => {
    if (anchor.current && typeof IntersectionObserver !== "undefined")
      return observeVisible(anchor.current, 0, () => setPhase("visible"));
  }, []);
  if (phase === "done") return null;
  if (phase === "waiting") return <div ref={anchor} className="h-0" aria-hidden="true" />;
  return <Offer cue={cue} finish={() => setPhase("done")} />;
}

function Offer({ cue, finish }: { cue: CloudSuggestion; finish(): void }) {
  const offered = useCloudOffered(useCloudPlan());
  const record = useStoreSelector(s => s.config?.onboarding);
  const dispatch = useStoreDispatch();
  const card = useRef<HTMLDivElement>(null);
  const counted = useRef(false);
  const source = cue.kind === "chat_result" ? "app_routines" : "app_settings";
  const placement = cue.kind;
  function count() {
    if (counted.current) return;
    const now = Date.now();
    if (!canSuggest(record, placement, now) ||
        (placement === "chat_result" && document.querySelector('[role="dialog"][aria-modal="true"]'))) {
      finish();
      return;
    }
    counted.current = true;
    dismissNotice(record, suggestionNotice(placement));
    dismissNotice(record, CLOUD_OFFER_NOTICE);
    rememberCloudPopupHere(now);
    track("cloud_entry_shown", { source, placement });
  }
  useEffect(() => {
    if (card.current && offered && !counted.current) return observeVisible(card.current, 0.5, count);
  }, [offered, record, placement]);
  if (!offered) return null;
  function choose(action: "clicked" | "dismissed") {
    count();
    finish();
    track("cloud_suggestion", { source, placement, action });
    if (action === "dismissed") return;
    if (placement === "phone_paired") dispatch({ type: "toggleAppSettings", open: false });
    dispatch({ type: "openCloudAdd", source, cue });
  }
  return <div ref={card} data-cloud-suggestion={placement} className="mt-2 flex max-w-[540px] items-start gap-2 rounded-xl border border-hairline/60 bg-card p-3">
    <Cloud size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
    <div className="min-w-0 flex-1 text-[13px] leading-[18px] text-ink-secondary">
      <p>{t(placement === "chat_result" ? "cloudSuggestion.result" : "cloudSuggestion.phone")}</p>
      <button type="button" className="mt-1 cursor-pointer font-medium text-accent-text hover:underline" onClick={() => choose("clicked")}>{t("pro.seePlans")}</button>
    </div>
    <button type="button" aria-label={t("notice.notNow")} className="ui-icon-button size-6 shrink-0" onClick={() => choose("dismissed")}><X size={14} aria-hidden="true" /></button>
  </div>;
}
