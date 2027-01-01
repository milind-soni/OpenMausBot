import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Info, KeyRound, RefreshCw } from "lucide-react";
import { MausAvatar } from "@/components/Avatar";
import { startCloudSetup } from "@/components/CloudIntent";
import { engineReady } from "@/components/EngineLibrary";
import { EngineCheckLine, useEngineLiveCheck } from "@/components/EngineLiveCheck";
import { EngineSetup } from "@/components/EngineSetup";
import { ProviderMark } from "@/components/ProviderIcons";
import { TeamHeader } from "@/components/team/TeamHeader";
import { staggerIndex } from "@/components/onboarding/beats/shared";
import { productName } from "@/lib/brand";
import { reopenCloudIntent, setPendingIntent, useCloudIntent } from "@/lib/cloud-intent";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MausMotion, MausState } from "@/lib/mascot";
import { useTeamShell } from "@/lib/team-shell";
import { withViewTransition } from "@/components/onboarding/view-transition";
import type { InstanceInfo } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openKeySettings } from "./keys/key-focus";

type Choice = "claude" | "codex" | "opencode" | "grok" | "superGrok";
type ChoiceKind = "claudeAgent" | "codex" | "opencodeGo" | "grokBuild" | "grokAgent";

export function cloudEngine(instances: readonly InstanceInfo[], driverKind: ChoiceKind): InstanceInfo | undefined {
  return instances.find((instance) => instance.driverKind === driverKind && instance.access !== "custom" && !instance.readOnly);
}

export function useCloudEngineChoices() {
  const { instances, disabledEngines } = useStoreSelector((s) => ({ instances: s.instances, disabledEngines: s.config?.disabledEngines }), sameFields);
  const { dispatch, refreshInstances } = useStoreActions();
  const [open, setOpen] = useState<Choice | null>(null);
  const [checking, setChecking] = useState(false);
  const recheck = async () => {
    setChecking(true);
    try {
      await refreshInstances();
    } finally {
      setChecking(false);
    }
  };
  const disabled = new Set(disabledEngines ?? []);
  const choices: Array<{ id: Choice; driverKind: ChoiceKind; label: string; hint: string }> = ([
    { id: "claude" as const, driverKind: "claudeAgent" as const, label: t("cloudSignIn.claude"), hint: t("cloudSignIn.claudeHint") },
    { id: "codex" as const, driverKind: "codex" as const, label: t("cloudSignIn.codex"), hint: t("cloudSignIn.codexHint") },
    // The server installs OpenCode's own build here, so it is offered before it is installed.
    ...(cloudEngine(instances, "opencodeGo")
      ? [{ id: "opencode" as const, driverKind: "opencodeGo" as const, label: t("cloudSignIn.opencode"), hint: t("cloudSignIn.opencodeHint") }]
      : []),
    ...(cloudEngine(instances, "grokBuild")?.snapshot.state === "available"
      ? [{ id: "grok" as const, driverKind: "grokBuild" as const, label: t("cloudSignIn.grokBuild"), hint: t("cloudSignIn.grokBuildHint") }]
      : []),
    // The official grok CLI on a SuperGrok sign-in, offered where it is installed.
    ...(cloudEngine(instances, "grokAgent")?.snapshot.state === "available"
      ? [{ id: "superGrok" as const, driverKind: "grokAgent" as const, label: t("cloudSignIn.superGrok"), hint: t("cloudSignIn.superGrokHint") }]
      : []),
  ]).filter((choice) => !disabled.has(choice.driverKind));
  const live = useEngineLiveCheck(choices.flatMap((choice) => cloudEngine(instances, choice.driverKind) ?? []));
  const shown = open !== null && choices.some((choice) => choice.id === open) ? open : null;
  useEffect(() => { if (open !== null && shown === null) setOpen(null); }, [open, shown]);
  return { instances, dispatch, open: shown, setOpen, checking, recheck, choices, live };
}

export type CloudEngineChoices = ReturnType<typeof useCloudEngineChoices>;

/** The provider tiles, the picked one's own sign-in, an API key, and what limits apply: the engine sign-in and the Cloud's welcome both show these. */
export function cloudEngineChoices(engines: CloudEngineChoices, { handing = false, columns }: { handing?: boolean; columns?: string } = {}): ReactNode {
  const { instances, dispatch, open, setOpen, checking, recheck, choices, live } = engines;
  return <>
    {choices.length > 0 && <div role="group" aria-label={t("cloudSignIn.title")} inert={handing} className={cn("mt-8 grid gap-3 transition-opacity duration-300 ease-out", columns ?? (choices.length === 3 ? "grid-cols-3" : "grid-cols-2"), handing && "opacity-40")}>
      {choices.map((choice, i) => {
        const picked = open === choice.id;
        const instance = cloudEngine(instances, choice.driverKind);
        const connected = Boolean(instance && engineReady(instance));
        // Connected through an API key, not a plan: say so rather than "Use your Claude subscription".
        const hint = connected && instance?.snapshot.account?.method === "api-key" ? t("cloudSignIn.keyHint") : choice.hint;
        return (
          <button
            key={choice.id}
            type="button"
            data-cloud-choice={choice.id}
            data-connected={connected || undefined}
            aria-expanded={picked}
            aria-controls="cloud-sign-in-panel"
            onClick={() => setOpen(picked ? null : choice.id)}
            className={cn(
              "animate-rise group relative flex flex-col rounded-2xl border p-4 text-left transition-[border-color,background-color,box-shadow,transform] duration-200 ease-out active:scale-[0.985]",
              picked
                ? "border-accent/70 bg-accent/[0.07] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-accent)_16%,transparent)]"
                : connected ? "border-success/60 bg-card/50 hover:bg-card" : "border-hairline/50 bg-card/50 hover:border-hairline hover:bg-card",
            )}
            style={staggerIndex(3 + i)}
          >
            <span className="flex items-start justify-between gap-2">
              <ProviderMark driverKind={choice.driverKind} size={24} />
              {connected
                ? <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[12px] font-medium text-success">
                    <Check size={12} strokeWidth={2.5} aria-hidden="true" />{t("cloudWelcome.engine.connected")}
                  </span>
                : <span aria-hidden="true" className={cn("flex size-[18px] items-center justify-center rounded-full border-[1.5px] transition-colors duration-200", picked ? "border-accent bg-accent" : "border-ink-secondary/40")}>
                    <span className={cn("size-1.5 rounded-full bg-accent-ink transition-transform duration-200 ease-out", picked ? "scale-100" : "scale-0")} />
                  </span>}
            </span>
            <span className="mt-5 block text-[15px] font-semibold leading-snug text-ink">{choice.label}</span>
            <span className="mt-1 block text-[13px] leading-snug text-ink-secondary">{hint}</span>
          </button>
        );
      })}
    </div>}

    {choices.map((choice) => {
      const instance = cloudEngine(instances, choice.driverKind);
      const check = instance && live.checks[instance.instanceId];
      return check ? <EngineCheckLine key={choice.id} name={choice.label} check={check} onRetry={() => void live.run(instance.instanceId)} /> : null;
    })}

    {open && !handing && (() => {
      const index = choices.findIndex((candidate) => candidate.id === open);
      const choice = choices[index]!;
      const instance = cloudEngine(instances, choice.driverKind);
      return (
        <div id="cloud-sign-in-panel" className="step-open mt-3">
          <div className="relative rounded-2xl border border-hairline/50 bg-card px-4 pb-4 pt-4">
            <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]" style={{ transform: `translateX(${(index / choices.length) * 100}%)` }}>
              <span className="absolute top-0 size-3 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] border-l border-t border-hairline/50 bg-card" style={{ left: `${50 / choices.length}%` }} />
            </span>
            <div key={open} className="animate-rise">
              {instance
                ? <EngineSetup instance={instance} unframed />
                : <p role="status" className="text-[13px] text-ink-secondary">{t("cloudSignIn.missing")}</p>}
            </div>
          </div>
        </div>
      );
    })()}

    <div className="animate-rise mt-7 flex items-center gap-3 text-[12px] text-ink-secondary" style={staggerIndex(3 + choices.length)}>
      <span className="h-px flex-1 bg-hairline/50" />
      {t("cloudSignIn.or")}
      <span className="h-px flex-1 bg-hairline/50" />
    </div>
    <div data-cloud-choice="api-key" className="animate-rise mt-4 flex flex-col items-center text-center" style={staggerIndex(4 + choices.length)}>
      <button
        type="button"
        onClick={() => dispatch(openKeySettings())}
        className="group inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-[14px] font-medium text-ink transition-[background-color,transform] duration-150 ease-out hover:bg-raised/60 active:scale-[0.97]"
      >
        <KeyRound size={15} aria-hidden="true" className="text-ink-secondary" />
        {t("cloudSignIn.apiKey")}
        <ArrowUpRight size={14} aria-hidden="true" className="text-ink-secondary transition-transform duration-150 ease-out group-hover:-translate-y-px group-hover:translate-x-px" />
      </button>
      <p className="mt-1 max-w-[380px] text-[12px] leading-relaxed text-ink-secondary">{t("cloudSignIn.apiKeyHint")}</p>
    </div>

    <p role="note" className="animate-rise mx-auto mt-8 flex max-w-[440px] gap-2 text-[12px] leading-relaxed text-ink-secondary" style={staggerIndex(5 + choices.length)}>
      <Info size={13} aria-hidden="true" className="mt-[3px] shrink-0" />
      <span>{t("cloudSignIn.limits")}</span>
    </p>

    <div className="animate-rise mt-5 flex items-center justify-center gap-1.5 text-[13px] text-ink-secondary" style={staggerIndex(6 + choices.length)}>
      <span>{t("cloudSignIn.signedIn")}</span>
      <button
        type="button"
        onClick={() => void recheck()}
        disabled={checking}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 font-medium text-ink transition-[background-color,transform] duration-150 ease-out hover:bg-raised active:scale-[0.97] disabled:opacity-60"
      >
        <RefreshCw size={12} aria-hidden="true" className={checking ? "animate-spin" : ""} />
        {checking ? t("common.checking") : t("common.checkAgain")}
      </button>
    </div>
  </>;
}

const TEXT_BUTTON = "flex h-9 items-center rounded-full px-3 text-[15px] leading-5 text-ink-secondary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50 touch:h-10";

/** The same choices for a whole team: whose bots will use the AI, the ways to connect one, and nothing else. */
function ConnectForTeam({ team, engines, job, credit, handing }: {
  team: string; engines: CloudEngineChoices; job: string | null; credit: string | undefined; handing: boolean;
}) {
  const { instances, dispatch, open, setOpen, checking, recheck, choices } = engines;
  const title = t("teamHome.connectAi.title", { team });
  const offered = choices.flatMap((choice) => {
    const instance = cloudEngine(instances, choice.driverKind);
    return instance ? [{ ...choice, instance }] : [];
  });
  const chosen = offered.find((choice) => choice.id === open);
  return (
    <main data-cloud-sign-in aria-label={title} className="flex min-w-0 flex-1 flex-col bg-app text-ink">
      <TeamHeader />
      <div className="settings-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-[412px] px-4 pb-16 pt-[14vh]">
          {job && (
            <figure data-cloud-intent-pending="" className="mb-8 rounded-[18px] bg-card px-3 py-2 text-[15px] leading-[22px] [overflow-wrap:anywhere]" style={{ viewTransitionName: "cloud-intent" }}>
              <p dir="auto">{job}</p>
              {handing
                ? <p role="status" className="text-[13px] leading-5 text-ink-secondary">{t("cloudSignIn.connected")}</p>
                : <button type="button" onClick={() => withViewTransition(() => reopenCloudIntent(true))} className="block rounded text-[13px] leading-5 text-ink-secondary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">{t("cloudIntent.edit")}</button>}
            </figure>
          )}
          <h1 className="text-balance text-center text-[17px] font-medium leading-6 [overflow-wrap:anywhere]">{title}</h1>
          {credit && <p role="status" className="mt-1 text-pretty text-center text-[14px] leading-5">{credit}</p>}
          <p className="mt-1 text-pretty text-center text-[14px] leading-5 text-ink-tertiary">{t("teamHome.connectAi.line")}</p>
          <div role="group" aria-label={title} inert={handing} className={cn("@container mt-6", handing && "opacity-40")}>
            <div className="grid gap-3 @min-[340px]:grid-cols-2">
              {offered.map(({ id, driverKind, label, hint }) => {
                const picked = chosen?.id === id, quiet = chosen && !picked;
                return (
                  <button key={id} type="button" data-cloud-choice={id} aria-expanded={picked} aria-controls="cloud-sign-in-panel" onClick={() => setOpen(picked ? null : id)}
                    className={cn("flex flex-col rounded-xl border-[1.25px] px-3 pb-2.5 pt-3 text-start outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus @min-[340px]:last:odd:col-span-2",
                      picked ? "border-ink bg-panel" : "border-ink/10 hover:border-ink/25")}>
                    <ProviderMark driverKind={driverKind} size={20} />
                    <span className={cn("mt-2 text-[15px] leading-5", quiet ? "text-ink-secondary" : "text-ink")}>{label}</span>
                    <span className={cn("text-pretty break-words text-[13px] leading-4", quiet ? "text-ink-tertiary" : "text-ink-secondary")}>{id === "grok" ? t("teamHome.connectAi.grokBuild") : hint}</span>
                  </button>
                );
              })}
            </div>
          </div>
          {chosen && !handing && (
            <div id="cloud-sign-in-panel" role="group" aria-label={chosen.label} data-team-steps="" className="mt-6">
              <EngineSetup key={chosen.id} instance={chosen.instance} unframed stepsOnly />
              <button type="button" onClick={() => void recheck()} disabled={checking} className={cn(TEXT_BUTTON, "mx-auto mt-2")}>{t(checking ? "common.checking" : "common.checkAgain")}</button>
            </div>
          )}
          <button type="button" onClick={() => dispatch(openKeySettings())} className={cn(TEXT_BUTTON, "mx-auto mt-6")}>{t("cloudSignIn.apiKey")}</button>
        </div>
      </div>
    </main>
  );
}

export function CloudEngineSignIn() {
  const engines = useCloudEngineChoices();
  const { ready, credit, team } = useStoreSelector((s) => ({
    team: s.config?.team?.name,
    ready: s.instances.some(engineReady),
    credit: s.instances.find((instance) => instance.trialCredit && instance.trialCredit !== "active")?.trialCredit,
  }), sameFields);
  const shell = useTeamShell();
  const store = useStoreRef();
  const dispatch = useStoreDispatch();
  const [motion, setMotion] = useState<{ kind: MausMotion; key: number }>({ kind: "none", key: 0 });
  // One frame late: a motion issued in the avatar's mounting commit is lost.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setMotion({ kind: "arrive", key: 1 }));
    return () => cancelAnimationFrame(frame);
  }, []);
  const { pending } = useCloudIntent();
  const [handing, setHanding] = useState(false);
  useEffect(() => {
    if (!pending || !ready) return;
    setHanding(true);
    setMotion({ kind: "success", key: 2 });
    const timer = setTimeout(() => {
      if (!startCloudSetup(pending, store.state(), dispatch)) setPendingIntent(null);
    }, 1200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, ready]);
  const creditLine = credit && t(credit === "used_up" ? "cloudSignIn.creditUsedUp" : "cloudSignIn.creditEnded");
  if (shell) return <ConnectForTeam team={team ?? ""} engines={engines} job={pending} credit={creditLine} handing={handing} />;
  let face: MausState = "curious";
  if (handing) face = "proud";
  else if (engines.checking) face = "searching";
  else if (engines.open) face = "listening";

  return (
    <main data-cloud-sign-in className="relative flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-app">
      <div className="stagger relative mx-auto flex w-full max-w-[540px] flex-col px-6 pb-12 pt-[clamp(48px,10vh,112px)]">
        <div className="animate-rise flex flex-col items-center text-center" style={staggerIndex(0)}>
          <MausAvatar color="green" state={face} motion={motion.kind} motionKey={motion.key} size={64} label={productName()} />
        </div>
        {pending && (
          <figure data-cloud-intent-pending className="mt-6 rounded-2xl bg-composer px-4 pb-3 pt-2.5 ring-1 ring-composer-ring" style={{ viewTransitionName: "cloud-intent" }}>
            <figcaption className="flex items-center justify-between gap-3 text-[12px] text-ink-secondary">
              {t("cloudIntent.pending")}
              {!handing && (
                <button type="button" onClick={() => withViewTransition(() => reopenCloudIntent(true))} className="rounded-md px-1.5 py-0.5 font-medium text-ink-secondary transition-colors hover:bg-raised hover:text-ink">
                  {t("cloudIntent.edit")}
                </button>
              )}
            </figcaption>
            <p className="mt-1 text-[14px] leading-relaxed text-ink">
              <span className="mr-1.5 inline-flex h-[21px] items-center rounded-md bg-accent/15 px-1.5 align-[1px] text-[13px] font-semibold text-accent">/setup</span>
              {pending}
            </p>
            {handing && (
              <p role="status" className="animate-rise mt-2 flex items-center gap-1.5 text-[13px] font-medium text-success">
                <Check size={14} strokeWidth={2.5} aria-hidden="true" />
                {t("cloudSignIn.connected")}
              </p>
            )}
          </figure>
        )}
        <h1 className={cn("animate-rise text-center text-[22px] font-semibold tracking-[-0.01em] text-ink", pending ? "mt-7" : "mt-5")} style={staggerIndex(1)}>
          {t(pending ? "cloudSignIn.titleForJob" : "cloudSignIn.title")}
        </h1>
        {credit && <p role="status" data-trial-credit={credit} className="animate-rise mx-auto mt-2 max-w-[440px] text-center text-[14px] font-medium leading-relaxed text-ink" style={staggerIndex(2)}>
          {creditLine}
        </p>}
        <p className="animate-rise mx-auto mt-2 max-w-[440px] text-center text-[14px] leading-relaxed text-ink-secondary" style={staggerIndex(2)}>
          {t(pending ? "cloudSignIn.introForJob" : "cloudSignIn.intro")}
        </p>

        {cloudEngineChoices(engines, { handing })}
      </div>
    </main>
  );
}
