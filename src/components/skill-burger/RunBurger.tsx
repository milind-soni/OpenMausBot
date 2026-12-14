import { Check, Play, Plus, X, XCircle } from "lucide-react";
import { useEffect, useId, useState, type CSSProperties } from "react";

import type { RunRow, RunView } from "../../../shared/skill-burger/run-view";
import { cn } from "@/lib/cn";
import { startComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { addBurgerPath, undoBurgerEdit } from "@/lib/skill-burger";
import { BurgerPill, PILL_ACTION, pillMarks, Sheen, WithCount } from "./BurgerPill";
import { computerText } from "./computer-line";
import { RowExtra, RunHistory } from "./RunExtras";
import { LayerIcon } from "./SkillBurger";

const SHEEN_PERIOD_MS = 2000;

/** The running step cooks: the same slow sheen as a bot's working phrase, and none with reduced motion. */
function Cooking({ text }: { text: string }) {
  const [delay] = useState(() => `-${Date.now() % SHEEN_PERIOD_MS}ms`);
  return (
    <span className="thinking-shimmer min-w-0 flex-1 truncate" style={{ "--sheen-period": `${SHEEN_PERIOD_MS}ms`, "--sheen-delay": delay } as CSSProperties}>
      {text}
      <span aria-hidden="true" className="thinking-sheen"><span data-text={text} /></span>
    </span>
  );
}

const ICON_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60 motion-reduce:transition-none";
const QUIET = "shrink-0 text-[11px] text-ink-tertiary";

function Row({ row }: { row: RunRow }) {
  const passed = row.state === "skipped" || row.state === "not_taken";
  const label = row.kind === "decide" ? t("skillBurger.run.decide", { question: row.label })
    : row.kind === "delegate" && row.who?.length ? t("skillBurger.layer.ask", { who: row.who.length > 1 ? t("skillBurger.draft.names", { some: row.who.slice(0, -1).join(", "), last: row.who[row.who.length - 1]! }) : row.who[0]! })
    : row.kind === "computer" && row.actions ? computerText(row.actions.first, row.actions.total)
    : row.label;
  const actions = row.actions;
  return (
    <li
      data-burger-layer={row.kind}
      data-status={row.state}
      className={cn(
        "burger-layer flex min-h-9 min-w-0 shrink-0 flex-col justify-center rounded-[8px] bg-card px-3 py-1.5 text-[13px] shadow-sm",
        row.detail && "burger-open",
        row.depth === 1 && "ms-5",
        passed && "opacity-50",
        row.state === "waiting" && "text-ink-secondary",
        row.state === "failed" && "text-danger",
      )}
    >
      {row.caseHeading && <span className="mb-0.5 text-[11px] font-medium text-ink-tertiary">{t("skillBurger.run.ifCase", { case: row.caseHeading })}</span>}
      <span className="flex min-w-0 items-center gap-2.5">
        <LayerIcon kind={row.kind} app={row.app} />
        {row.state === "running" ? <Cooking text={label} /> : <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>}
        {row.kind === "ai" && row.state !== "running" && <span className={QUIET}>{t("skillBurger.aiTag")}</span>}
        {actions && actions.total > 1 && row.state !== "done" && row.state !== "waiting" && <span className={QUIET} data-burger-actions>{t("skillBurger.computer.progress", { done: actions.done, total: actions.total })}</span>}
        {row.state === "skipped" && <span className={QUIET}>{t("skillBurger.run.skipped")}</span>}
        {row.state === "not_taken" && <span className={QUIET}>{t("skillBurger.run.notThisTime")}</span>}
        {row.state === "done" && row.kind !== "decide" && <Check size={14} aria-label={t("skillBurger.run.done")} className="shrink-0 text-success" />}
        {row.state === "failed" && <XCircle size={14} aria-label={t("skillBurger.failed")} className="shrink-0" />}
      </span>
      {row.cases && (
        <span className="mt-1 flex flex-wrap gap-1 ps-[26px]">
          {row.cases.map((one) => (
            <span key={one} data-case={one} data-chosen={row.chosen === one ? "true" : undefined}
              className={cn("rounded-full px-2 py-px text-[11px]", row.chosen === one ? "bg-accent/15 text-accent-text" : "bg-ink/[0.05] text-ink-secondary")}>
              {one}
            </span>
          ))}
        </span>
      )}
      {row.error && <span className="mt-0.5 truncate ps-[26px] text-[12px]" title={row.error}>{row.error}</span>}
      {!row.error && actions?.stopped && (
        <span className="mt-0.5 truncate ps-[26px] text-[12px] text-ink-secondary" title={actions.stopped} data-burger-stopped>
          {t("skillBurger.computer.stopped", { index: Math.min(actions.done + 1, actions.total), why: actions.stopped })}
        </span>
      )}
      {row.detail && <RowExtra detail={row.detail} label={label} />}
    </li>
  );
}

type Offer = { state: "idle" } | { state: "adding" } | { state: "added"; undo: string } | { state: "undone" } | { state: "error"; message: string };

/** The burger card while a saved Skill Burger runs: its steps cook and stack as the run goes, and a case nobody saved steps
 * for ends with a quiet one-tap offer to keep what the bot did. */
export function RunBurger({ view, summary, botId, threadId, busy, canWrite, onDismiss, edited }: {
  view: RunView;
  summary: string;
  botId: string;
  threadId: string;
  busy: boolean;
  /** Whether the person may write in this chat: a stopped run's Go on fills their message box. */
  canWrite: boolean;
  onDismiss: () => void;
  /** Set when the turn changed the burger's steps: its Undo. */
  edited?: { undo: string };
}) {
  // Closed until someone taps the pill: never opened by a run going, finishing or failing.
  const [folded, setFolded] = useState(true);
  const panelId = useId();
  const [offer, setOffer] = useState<Offer>({ state: "idle" });
  const [editUndone, setEditUndone] = useState(false);
  const live = view.rows.some((row) => row.state === "running");
  const stoppedAt = view.rows.find((row) => row.state === "failed");
  const failed = Boolean(stoppedAt);
  // The case offered stays named after its path is added, so its Undo stays in reach.
  const [offered, setOffered] = useState(view.missing);
  useEffect(() => { if (view.missing) setOffered(view.missing); }, [view.missing]);
  const missing = view.missing ?? (offer.state === "idle" ? undefined : offered);
  const toggleLabel = folded ? t("skillBurger.expand") : t("skillBurger.collapse");
  const fail = (cause: unknown) => setOffer({ state: "error", message: cause instanceof Error && cause.message ? cause.message : t("skillBurger.run.addPathFailed") });

  const addPath = async () => {
    if (!missing || offer.state === "adding") return;
    setOffer({ state: "adding" });
    try {
      const { undo } = await addBurgerPath({ name: view.name, runBotId: botId, threadId, run: view.run, decide: missing.decide, case: missing.case });
      setOffer({ state: "added", undo });
    } catch (cause) {
      fail(cause);
    }
  };
  const undo = async (id: string, after: () => void) => {
    try {
      await undoBurgerEdit({ name: view.name, undo: id });
      after();
    } catch (cause) {
      fail(cause);
    }
  };

  const status = edited ? t("skillBurger.run.updated")
    : live ? t("skillBurger.run.running")
    : failed ? t("skillBurger.run.stopped")
    : view.run ? t("skillBurger.run.finished")
    : "";
  const ran = view.rows.filter((row) => row.state === "done").length;
  const added = offer.state === "added";
  const pillLabel = edited ? (editUndone ? t("skillBurger.run.editUndone") : t("skillBurger.run.updated"))
    : live ? <Sheen text={t("skillBurger.pill.running", { count: ran })}><WithCount template={t("skillBurger.pill.running")} count={ran} /></Sheen>
    : failed ? t("skillBurger.pill.stopped")
    : <WithCount template={t("skillBurger.layersMany")} count={ran} />;
  const pillAction = edited
    ? (editUndone ? undefined : <button type="button" onClick={() => void undo(edited.undo, () => setEditUndone(true))} className={PILL_ACTION}>{t("common.undo")}</button>)
    : missing && !busy && !live && !added && offer.state !== "undone"
      ? <button type="button" onClick={() => void addPath()} disabled={offer.state === "adding"} title={t("skillBurger.run.addPath", { case: missing.case })} className={PILL_ACTION}><Plus size={12} aria-hidden="true" />{t("skillBurger.pill.addPath")}</button>
      : stoppedAt && view.run && canWrite && !busy && !live
        // The run waits at its failed step: the bot fixes what broke and resumes it from there, the steps before not run again.
        ? <button type="button" onClick={() => startComposerDraft(`bot:${botId}:${threadId}`, t("skillBurger.run.goOnMessage", { step: stoppedAt.label, run: view.run }), [])} title={t("skillBurger.run.goOn", { step: stoppedAt.label })} className={PILL_ACTION}><Play size={12} aria-hidden="true" />{t("skillBurger.pill.goOn")}</button>
      : !live && !failed && view.run ? <span className="flex size-7 shrink-0 items-center justify-center text-success"><Check size={14} aria-label={t("skillBurger.run.done")} /></span> : undefined;
  return (
    <section
      aria-label={t("skillBurger.aria")}
      data-skill-burger={live ? "running" : failed ? "failed" : edited ? "edited" : "ran"}
      className="skill-burger pointer-events-auto flex max-w-full flex-col items-end gap-1.5 text-ink"
    >
      <div id={panelId} className="burger-fold w-[21rem] max-w-full" data-folded={folded ? "true" : "false"} inert={folded} aria-hidden={folded || undefined}>
      <div className="flex min-h-0 flex-col gap-[3px]">
      <div className="burger-bun burger-bun-top relative flex items-start gap-1.5 rounded-t-[18px] rounded-b-[8px] bg-raised px-3 pb-2 pt-3.5 shadow-sm">
        <span aria-hidden="true" className="burger-sesame" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span dir="auto" className="min-w-0 truncate text-[13px] font-medium" title={summary}>{summary}</span>
          <span className="truncate text-[12px] text-ink-secondary">{status}</span>
        </div>
        <button type="button" onClick={onDismiss} aria-label={t("skillBurger.dismiss")} title={t("skillBurger.dismiss")} className={ICON_BUTTON}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>

        <ol aria-label={t("skillBurger.layers")} className="burger-layers flex max-h-72 min-h-0 flex-col gap-[3px] overflow-y-auto">
          {view.rows.map((row) => <Row key={row.id} row={row} />)}
        </ol>
        {view.name && !live && <div className="mt-[3px]"><RunHistory name={view.name} botId={botId} threadId={threadId} refreshKey={`${view.run}:${failed}:${busy}`} /></div>}

      {(offer.state === "added" || offer.state === "undone") && (
        <div className="burger-bun burger-bun-bottom flex min-h-10 items-center rounded-b-[18px] rounded-t-[8px] bg-raised shadow-sm">
          {offer.state === "added" ? (
            <div className="flex w-full items-center gap-2 px-3 text-[13px]">
              <Check size={14} aria-hidden="true" className="shrink-0 text-success" />
              <span className="min-w-0 flex-1 truncate">{t("skillBurger.run.pathAdded", { case: missing!.case })}</span>
              <button type="button" onClick={() => void undo(offer.undo, () => setOffer({ state: "undone" }))} className="shrink-0 rounded-md px-1.5 py-0.5 font-medium text-accent-text outline-none hover:bg-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent/60">
                {t("common.undo")}
              </button>
            </div>
          ) : <span className="px-3 text-[13px] text-ink-secondary">{t("skillBurger.run.pathUndone")}</span>}
        </div>
      )}
      </div>
      </div>
      {offer.state === "error" && <p role="alert" className="px-3 text-[12px] text-danger">{offer.message}</p>}
      <BurgerPill
        marks={pillMarks(view.rows.filter((row) => row.kind !== "decide"))}
        label={<span role="status" aria-live="polite" aria-atomic="true">{pillLabel}</span>}
        tone={failed ? "danger" : "normal"}
        open={!folded}
        controls={panelId}
        toggleLabel={toggleLabel}
        onToggle={() => setFolded((value) => !value)}
        action={pillAction}
      />
    </section>
  );
}
