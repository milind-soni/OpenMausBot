// A person shows a bot what to do in its own browser, then saves the steps as a Skill Burger. The panel sits under the
// browser's address row: a recording status while it watches, then the drafted steps, editable and saved in one go.
import { Check, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { compileRecording, discardRecording, saveBurger, startTeaching, stopTeaching, type SavedRecording } from "@/lib/skill-burger";
import type { DraftView } from "../../../shared/skill-burger/draft-view";
import { DraftInputs, DraftSteps, type InputChoices } from "./DraftSteps";

type Phase =
  | { state: "idle" }
  | { state: "starting" }
  | { state: "recording" }
  | { state: "reading" }
  | { state: "preview"; recording: SavedRecording; draft: DraftView }
  | { state: "saving" }
  | { state: "saved" }
  | { state: "error"; message: string };

const messageOf = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);
const row = "flex min-h-10 shrink-0 items-center gap-2 border-b border-hairline/40 bg-card px-3 text-[13px] text-ink";

/** `open` starts watching; the person stops on the same bar, and the steps saved land in every chat's Skill Burgers. */
export function TeachMe({ botId, threadId, open, onClose }: { botId: string; threadId: string; open: boolean; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ state: "idle" });
  const [summary, setSummary] = useState("");
  const [problem, setProblem] = useState("");
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [inputs, setInputs] = useState<InputChoices>({});
  const summaryField = useRef<HTMLInputElement>(null);
  const begun = useRef(false);
  const cancelled = useRef(false);
  // A demonstration on disk from Stop but not yet saved as a burger: leaving it must not leave the file behind.
  const saved = useRef<SavedRecording | null>(null);
  // The server keeps watching until Stop or Discard answers, so a failed Stop must still own the cancellation.
  const watching = useRef(false);
  // A close in flight owns the panel: Stop must not paint a preview for a recording it just discarded.
  const closing = useRef(false);
  const [closingUi, setClosingUi] = useState(false);

  useEffect(() => {
    if (!open || begun.current) return;
    begun.current = true;
    setPhase({ state: "starting" });
    void startTeaching(botId, threadId).then(
      () => {
        if (cancelled.current) { void stopTeaching(botId, threadId, true).catch(() => undefined); return; }
        watching.current = true;
        setPhase({ state: "recording" });
      },
      (cause) => { if (!cancelled.current) setPhase({ state: "error", message: messageOf(cause, t("skillBurger.teach.startFailed")) }); },
    );
  }, [open, botId, threadId]);

  useEffect(() => () => {
    cancelled.current = true;
    if (watching.current) void stopTeaching(botId, threadId, true).catch(() => undefined);
    const recording = saved.current;
    saved.current = null;
    if (recording) void discardRecording(botId, recording.id).catch(() => undefined);
  }, [botId, threadId]);
  useEffect(() => { if (phase.state === "preview") summaryField.current?.focus(); }, [phase.state]);

  const showProblem = (message: string) => {
    setPhase((current) => (current.state === "preview" ? current : { state: "error", message }));
    setProblem(message);
  };

  const close = async () => {
    if (closing.current) return;
    closing.current = true;
    setClosingUi(true);
    try {
      const recording = saved.current;
      if (recording) {
        try {
          await discardRecording(botId, recording.id);
        } catch (cause) {
          showProblem(messageOf(cause, t("skillBurger.teach.discardFailed")));
          return;
        }
        saved.current = null;
      }
      if (watching.current) {
        try {
          await stopTeaching(botId, threadId, true);
        } catch (cause) {
          showProblem(messageOf(cause, t("skillBurger.teach.discardFailed")));
          return;
        }
        watching.current = false;
      }
      if (cancelled.current) return;
      setPhase({ state: "idle" });
      begun.current = false;
      setSummary("");
      setProblem("");
      setSkipped(new Set());
      setInputs({});
      onClose();
    } finally {
      closing.current = false;
      setClosingUi(false);
    }
  };

  const stop = async () => {
    setPhase({ state: "reading" });
    try {
      const recording = await stopTeaching(botId, threadId);
      watching.current = false;
      if (closing.current) {
        if (recording) void discardRecording(botId, recording.id).catch(() => undefined);
        return;
      }
      if (cancelled.current) {
        if (recording) void discardRecording(botId, recording.id).catch(() => undefined);
        return;
      }
      if (!recording) throw new Error(t("skillBurger.teach.empty"));
      saved.current = recording;
      const draft = await compileRecording(botId, recording.id);
      if (cancelled.current || closing.current) return;
      if (!draft) throw new Error(t("skillBurger.teach.empty"));
      setSummary("");
      setProblem("");
      setSkipped(new Set());
      setInputs({});
      setPhase({ state: "preview", recording, draft });
    } catch (cause) {
      if (!cancelled.current) setPhase({ state: "error", message: messageOf(cause, t("skillBurger.teach.readFailed")) });
    }
  };

  const save = async (preview: Extract<Phase, { state: "preview" }>) => {
    const words = summary.trim();
    if (!words) { setProblem(t("skillBurger.teach.needSummary")); return; }
    setProblem("");
    setPhase({ state: "saving" });
    try {
      const changed = Object.fromEntries(Object.entries(inputs).filter(([, choice]) => choice.name !== undefined || choice.value !== undefined));
      await saveBurger({
        botId, recordingId: preview.recording.id, summary: words,
        ...(skipped.size ? { skip: [...skipped] } : {}), ...(Object.keys(changed).length ? { inputs: changed } : {}),
      });
      saved.current = null;
      setPhase({ state: "saved" });
    } catch (cause) {
      setPhase(preview);
      setProblem(messageOf(cause, t("skillBurger.saveFailed")));
    }
  };

  if (phase.state === "idle") return null;
  if (phase.state === "saved") {
    return (
      <div className={row} role="status" data-teach-me="saved">
        <Check size={14} aria-hidden="true" className="shrink-0 text-success" />
        <span className="min-w-0 flex-1 truncate">{t("skillBurger.saved")}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={close}>{t("common.done")}</button>
      </div>
    );
  }
  if (phase.state === "error") {
    return (
      <div className={row} role="alert" data-teach-me="error">
        <span className="min-w-0 flex-1 text-danger">{phase.message}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={close}>{t("common.close")}</button>
      </div>
    );
  }
  if (phase.state === "starting" || phase.state === "reading" || phase.state === "saving") {
    const text = phase.state === "starting" ? t("skillBurger.teach.starting") : phase.state === "reading" ? t("skillBurger.teach.reading") : t("skillBurger.teach.saving");
    return (
      <div className={row} role="status" data-teach-me={phase.state}>
        <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin text-ink-secondary motion-reduce:animate-none" />
        <span className="min-w-0 flex-1 truncate">{text}</span>
      </div>
    );
  }
  if (phase.state === "recording") {
    return (
      <div className={row} role="status" data-teach-me="recording">
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />
        <span className="min-w-0 flex-1 truncate">{t("skillBurger.teach.recording")}</span>
        <button type="button" disabled={closingUi} onClick={close} className="rounded-md px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06]">{t("skillBurger.teach.discard")}</button>
        <button type="button" className="ui-button ui-button-sm" disabled={closingUi} onClick={() => void stop()}>{t("skillBurger.teach.stop")}</button>
      </div>
    );
  }
  const { draft } = phase;
  return (
    <section aria-label={t("skillBurger.teach.title")} data-teach-me="preview" className="max-h-[55%] shrink-0 overflow-y-auto border-b border-hairline/40 bg-card px-3 py-2.5 text-ink">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 text-[14px] font-semibold">{t("skillBurger.teach.title")}</h2>
        <button type="button" onClick={close} className="rounded-md px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06]">{t("skillBurger.teach.discard")}</button>
        <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={closingUi} onClick={() => void save(phase)}>{t("skillBurger.teach.save")}</button>
      </div>
      <label className="mt-2 flex min-w-0 flex-col gap-1">
        <span className="text-[11px] text-ink-tertiary">{t("skillBurger.teach.summary")}</span>
        <input
          ref={summaryField}
          dir="auto"
          value={summary}
          maxLength={160}
          onChange={(event) => setSummary(event.target.value)}
          placeholder={t("skillBurger.teach.summaryPlaceholder")}
          className="min-w-0 rounded-lg border border-hairline/60 bg-card px-2 py-1 text-[13px] text-ink outline-none focus:border-accent"
        />
      </label>
      <div className="mt-2 flex flex-col gap-[3px]">
        <DraftInputs inputs={draft.inputs} choices={inputs} disabled={false} onChange={(name, choice) => setInputs((current) => ({ ...current, [name]: choice }))} />
        <DraftSteps steps={draft.steps} skipped={skipped} onSkip={setSkipped} disabled={false} />
      </div>
      {problem && <p role="alert" className="mt-2 text-[12px] text-danger">{problem}</p>}
    </section>
  );
}
