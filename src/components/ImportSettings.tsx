// Settings → Import: everything that brings work in from elsewhere, in one place. "From your AI apps" brings the skills
// and MCP servers another AI tool keeps on this computer.
import { BookOpen, Check, ChevronDown, Info, Loader2, Plug } from "lucide-react";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { SettingRow, SettingsLook, SettingsMark, SettingsRows } from "./SettingsPrimitives";

import { track } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { importOutcome, localSetupImport, setupImportApi, skillsSummary, toolsSummary, type SetupImportClient } from "@/lib/setup-import";
import { useStoreSelector } from "@/state/store-select";
import { detectionCount, detectionSources, type SetupDetection, type SetupImportResult, type SetupSource } from "../../shared/setup-import";
import { GrokBotMark } from "./GrokBotMark";
import { HermesMark } from "./HermesMark";
import { GrokMoveDialog } from "./lazy-screens";
import { OpenClawMark } from "./OpenClawMark";
import { CodexUserSkillsSwitch } from "./CodexUserSkillsSwitch";
import { ClaudeMark, CodexMark, CursorMark, PresetProviderMark } from "./ProviderIcons";

function SourceMarks({ sources }: { sources: readonly SetupSource[] }) {
  const marks = [...new Set(sources.map((source) => (source === "claudeDesktop" ? "claudeCode" : source)))];
  return (
    <span className="mr-1.5 inline-flex items-center gap-1 align-[-1px]" aria-hidden="true">
      {marks.map((source) => {
        switch (source) {
          case "codex": return <CodexMark key={source} size={12} />;
          case "cursor": return <CursorMark key={source} size={12} />;
          case "gemini": return <PresetProviderMark key={source} preset="google" size={12} />;
          case "hermes": return <HermesMark key={source} size={12} />;
          case "openclaw": return <OpenClawMark key={source} size={12} />;
          default: return <ClaudeMark key={source} size={12} />;
        }
      })}
    </span>
  );
}

export function ImportRow({ icon, label, summary, hint, sources, checked, disabled, onChange }: {
  icon: ReactNode;
  label: string;
  summary: string;
  hint: string;
  sources: readonly SetupSource[];
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (useContext(SettingsLook)) {
    return (
      <label className="flex items-center gap-6 py-2">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5 text-[13px] leading-5 text-ink"><SourceMarks sources={sources} />{label}</span>
          <span className="text-[12px] leading-4 text-ink-secondary">{summary}</span>
        </span>
        <input type="checkbox" className="size-4 shrink-0 accent-[var(--color-accent)]" checked={checked} disabled={disabled}
          aria-label={label} onChange={(event) => onChange(event.target.checked)} />
      </label>
    );
  }
  return (
    <label className={cn("flex items-start gap-3 px-3.5 py-3 transition-colors", disabled ? "cursor-default" : "cursor-pointer hover:bg-raised/40")}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 cursor-[inherit] accent-[var(--color-accent)]"
      />
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-ink-secondary">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        {/* One run of text, so a narrow card wraps the summary under the label, marks included. */}
        <span className="text-[13px] leading-5 text-ink-secondary">
          <span className="mr-2 text-[14px] font-medium text-ink">{label}</span>
          <SourceMarks sources={sources} />
          {summary}
        </span>
        <span className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{hint}</span>
      </span>
    </label>
  );
}

const BUTTON = "inline-flex items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink disabled:opacity-40";

export interface AiAppsImportViewProps {
  local: boolean;
  /** undefined while looking; null when the look failed. */
  detection: SetupDetection | null | undefined;
  chosen: { skills: boolean; tools: boolean };
  status: "idle" | "working" | "failed";
  result: SetupImportResult | null;
  onChoose: (chosen: { skills: boolean; tools: boolean }) => void;
  onBring: () => void;
  /** Settings' error line: Try again (look or bring again) and Skip (put the failure away) */
  onRetry?: () => void;
  onSkip?: () => void;
}

function selectedImport(detection: SetupDetection, chosen: AiAppsImportViewProps["chosen"]) {
  const skills = chosen.skills && detection.skills.length > 0;
  const tools = chosen.tools && detection.tools.length > 0;
  return skills || tools ? { ...(skills && { skills: true }), ...(tools && { tools: true }) } : null;
}

export function AiAppsImportView({ local, detection, chosen, status, result, onChoose, onBring, onRetry, onSkip }: AiAppsImportViewProps) {
  const working = status === "working";
  const settings = useContext(SettingsLook);
  // In Settings a failure is the row's error line (§6.5: 12/16 danger, 4 under the description, ending in Try again),
  // with Skip as the row's quiet button, never a dead end.
  if (settings && local && (detection === null || status === "failed")) {
    return (
      <div data-import-section="apps" className="contents">
        <SettingRow title={t("settings.import.appsTitle")} subtitle={t("settings.import.appsShort")}
          message={<span role="alert" className="text-danger">{t(detection === null ? "settings.import.lookFailed" : "settings.import.bringFailed")}
            {onRetry && <>{" "}<button type="button" data-import-retry="" className="cursor-pointer text-accent-text hover:underline focus-visible:underline" onClick={onRetry}>{t("common.tryAgain")}</button></>}</span>}>
          {onSkip && <button type="button" data-import-skip="" className="settings-quiet cursor-pointer" onClick={onSkip}>{t("settings.import.skip")}</button>}
        </SettingRow>
      </div>
    );
  }
  const buttonClass = settings ? "ui-button self-end gap-1.5" : BUTTON;
  let body;
  if (!local) body = <p className="text-[13px] text-ink-secondary">{t("settings.import.appsLocalOnly")}</p>;
  else if (detection === undefined) {
    body = <p className="flex items-center gap-2 text-[13px] text-ink-secondary"><Loader2 size={14} className="animate-spin" />{t("settings.import.appsLooking")}</p>;
  } else if (result) {
    const { line, notes, done } = importOutcome(result);
    body = (
      <div role="status" className="flex items-start gap-3">
        <span className={cn("mt-px flex size-5 shrink-0 items-center justify-center rounded-full", done ? "bg-success/15 text-success" : "bg-control text-ink-secondary")}>
          {done ? <Check size={12} strokeWidth={3} /> : <Info size={12} strokeWidth={2.5} />}
        </span>
        <div className="min-w-0">
          <p className="text-[14px] font-medium text-ink">{line}</p>
          {notes.map((note) => <p key={note} className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{note}</p>)}
        </div>
      </div>
    );
  } else if (!detection || detectionCount(detection) === 0) {
    body = <p className="text-[13px] text-ink-secondary">{detection === null ? t("onboarding.import.error") : t("settings.import.appsNothing")}</p>;
  } else {
    body = (
      <>
        <div className={settings ? "flex flex-col" : "divide-y divide-hairline/40 overflow-hidden rounded-xl border border-hairline/40"}>
          {detection.skills.length > 0 && (
            <ImportRow icon={<BookOpen size={15} />} label={t("onboarding.import.skills")} summary={skillsSummary(detection)}
              hint={t("onboarding.import.skillsHint")} sources={detectionSources(detection.skills)} checked={chosen.skills}
              disabled={working} onChange={(skills) => onChoose({ ...chosen, skills })} />
          )}
          {detection.tools.length > 0 && (
            <ImportRow icon={<Plug size={15} />} label={t("onboarding.import.tools")} summary={toolsSummary(detection)}
              hint={t("onboarding.import.toolsHint")} sources={detectionSources(detection.tools)} checked={chosen.tools}
              disabled={working} onChange={(tools) => onChoose({ ...chosen, tools })} />
          )}
        </div>
        {status === "failed" && <p role="alert" className="mt-3 text-[13px] text-danger">{t("onboarding.import.error")}</p>}
        {settings && detection.skills.length > 0 && <p className="text-[12px] leading-4 text-ink-secondary">{t("settings.import.skillsOnce")}</p>}
        <button onClick={onBring} disabled={working || !selectedImport(detection, chosen)} className={cn(buttonClass, !settings && "mt-3")}>
          {working && <Loader2 size={14} className="animate-spin" />}
          {working ? t("onboarding.import.bringing") : t("onboarding.import.bring")}
        </button>
      </>
    );
  }
  if (settings && !local) {
    // Only the desktop app on the computer running MausBot can read that computer's AI apps: the row stays, inert.
    return (
      <div data-import-section="apps" className="contents">
        <SettingRow title={t("settings.import.appsTitle")} subtitle={t("settings.import.appsShort")} inert={t("settings.import.appsLocalOnly")} inertText={t("settings.import.appsLocalOnly")}>
          <button type="button" className="ui-button" tabIndex={-1}>{t("settings.import.choose")}</button>
        </SettingRow>
      </div>
    );
  }
  if (settings) {
    return (
      <div data-import-section="apps" className="flex flex-col gap-2 px-4 py-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-[14px] leading-5 text-ink">{t("settings.import.appsTitle")}</span>
          <span className="text-[13px] leading-[18px] text-ink-secondary">{t("settings.import.appsShort")}</span>
        </div>
        {body}
      </div>
    );
  }
  return (
    <section data-import-section="apps" className="rounded-xl bg-card p-4">
      <div className="text-[15px] font-medium text-ink">{t("settings.import.appsTitle")}</div>
      <div className="mt-0.5 text-[13px] leading-relaxed text-ink-secondary">{t("settings.import.appsSubtitle")}</div>
      <div className="mt-4">{body}</div>
    </section>
  );
}

/** The welcome step's importer, outside the tour: look, tick, bring in. */
function AiAppsImport({ client, local }: { client: SetupImportClient; local: boolean }) {
  const [detection, setDetection] = useState<SetupDetection | null | undefined>(undefined);
  const [chosen, setChosen] = useState({ skills: true, tools: true });
  const [status, setStatus] = useState<"idle" | "working" | "failed">("idle");
  const [result, setResult] = useState<SetupImportResult | null>(null);
  const [look, setLook] = useState(0);

  useEffect(() => {
    if (!local) return;
    const controller = new AbortController();
    setDetection(undefined);
    client.detect(controller.signal).then(setDetection, () => setDetection(null));
    return () => controller.abort();
  }, [client, local, look]);

  const bring = async () => {
    if (!detection || status === "working") return;
    const request = selectedImport(detection, chosen);
    if (!request) return;
    setStatus("working");
    try {
      const brought = await client.apply(request);
      track("setup_import_applied", { skills: brought.skills?.added.length ?? 0, tools: brought.tools?.added.length ?? 0 });
      setResult(brought);
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  };

  return <AiAppsImportView local={local} detection={detection} chosen={chosen} status={status} result={result} onChoose={setChosen} onBring={() => void bring()}
    onRetry={() => (status === "failed" ? void bring() : setLook((count) => count + 1))}
    onSkip={() => (status === "failed" ? setStatus("idle") : setDetection({ skills: [], tools: [] }))} />;
}

export function GrokImportSection() {
  const [started, setStarted] = useState(false);
  const [open, setOpen] = useState(false);
  if (useContext(SettingsLook)) {
    return (
      <div data-import-section="grok" data-settings-block="grok-move" className="flex flex-col">
        <SettingRow title={t("settings.import.grokTitle")} subtitle={t("settings.import.grokLineChats")} leading={<SettingsMark><GrokBotMark size={18} /></SettingsMark>}>
          <button type="button" className="ui-button" data-grok-move-open aria-expanded={open} onClick={() => { setStarted(true); setOpen(!open); }}>{t(open ? "common.close" : "settings.import.moveAction")}</button>
        </SettingRow>
        {started && <div className={open ? "px-4 pb-3" : "hidden"}><GrokMoveDialog inline onClose={() => { setStarted(false); setOpen(false); }} /></div>}
      </div>
    );
  }
  return (
    <section data-import-section="grok" className="rounded-xl bg-card p-4">
      <div className="flex items-center gap-2 text-[15px] font-medium text-ink"><GrokBotMark size={16} />{t("settings.import.grokTitle")}</div>
      <div className="mt-0.5 text-[13px] leading-relaxed text-ink-secondary">{t("settings.import.grokSubtitle")}</div>
      <button type="button" data-grok-move-open aria-expanded={open} onClick={() => { setStarted(true); setOpen(!open); }} className={cn(BUTTON, "mt-3")}>
        {t("settings.import.grokTitle")}
        <ChevronDown size={14} aria-hidden="true" className={cn("transition-transform", open && "rotate-180")} />
      </button>
      {started && <div className={open ? undefined : "hidden"}><GrokMoveDialog inline onClose={() => { setStarted(false); setOpen(false); }} /></div>}
    </section>
  );
}

export function ImportSettings({ client = setupImportApi, aiApps = true, children }: { client?: SetupImportClient; aiApps?: boolean; children?: ReactNode }) {
  const cloudHome = useStoreSelector((s) => s.config?.cloudHome === true);
  if (useContext(SettingsLook)) {
    return (
      <SettingsRows>
        <GrokImportSection />
        {aiApps && <AiAppsImport client={client} local={localSetupImport(cloudHome)} />}
        {aiApps && <CodexUserSkillsSwitch />}
        {children}
      </SettingsRows>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <GrokImportSection />
      <AiAppsImport client={client} local={localSetupImport(cloudHome)} />
      <CodexUserSkillsSwitch />
      {children}
    </div>
  );
}
