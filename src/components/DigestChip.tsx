import { useState } from "react";
import { ClipboardList } from "lucide-react";

import { t } from "@/lib/i18n";
import { memoInLocale } from "@/lib/locale-memo";
import type { LocaleKey } from "@/locales";
import { formatDuration } from "@/lib/usage-trace";
import { api } from "@/state/api";
import type { Message } from "@/state/store";
import { KEPT_FILES_MS, type DigestFiles } from "../../shared/digest";
import { traceRootId } from "../../shared/usage-trace";
import { EXCERPT_SUMMARY_HEADER } from "../../shared/wire";
import { TraceDialog } from "./lazy-screens";

const WORK_KEY: Record<"noFiles" | "oneFile" | "files", Record<"oneTool" | "tools", LocaleKey>> = {
  noFiles: { oneTool: "chat.digestChipNoFilesOne", tools: "chat.digestChipNoFiles" },
  oneFile: { oneTool: "chat.digestChipOneEach", tools: "chat.digestChipOneFile" },
  files: { oneTool: "chat.digestChipOneTool", tools: "chat.digestChip" },
};
const one = (count: number | string) => String(count) === "1";
const link = "shrink-0 text-accent hover:underline";

function PutBackFiles({ botId, threadId, turnId, files, onError }: { botId: string; threadId: string; turnId: string; files: DigestFiles; onError: (error: string | null) => void }) {
  const [step, setStep] = useState<"idle" | "confirm" | "working">("idle");
  const [answered, setAnswered] = useState<{ back: boolean; files: DigestFiles } | null>(null);
  if (answered !== null && answered.files !== files) setAnswered(null);
  const back = answered?.files === files ? answered.back : files.putBack === true;
  const run = async (undo: boolean) => {
    setStep("working");
    onError(null);
    try {
      await api(`/api/bots/${botId}/turns/${turnId}/put-back-files`, { method: "POST", body: JSON.stringify({ threadId, ...(undo ? { undo: true } : {}) }) });
      setAnswered({ back: !undo, files });
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
    setStep("idle");
  };
  return (
    <span className="flex flex-wrap items-center gap-x-2 text-[12px] text-ink-secondary" data-testid="put-back-files">
      {step === "idle" && !back && <button type="button" className={link} onClick={() => setStep("confirm")}>{t("chat.putBackFiles")}</button>}
      {step === "confirm" && (
        <>
          <span>{t("chat.putBackFilesConfirm")}</span>
          <button type="button" className={link} onClick={() => void run(false)} data-testid="put-back-files-confirm">{t("chat.putBackFilesYes")}</button>
          <button type="button" className={link} onClick={() => setStep("idle")}>{t("files.cancel")}</button>
        </>
      )}
      {step === "working" && <span>{t("chat.putBackFilesWorking")}</span>}
      {step === "idle" && back && (
        <>
          <span>{t("chat.putBackFilesDone")}</span>
          <button type="button" className={link} onClick={() => void run(true)}>{t("approval.applied.undo")}</button>
        </>
      )}
    </span>
  );
}

/** The latest step again: its files go back as they were before it, then the person's request runs again. */
export function canRedoFiles(digest: NonNullable<Message["digest"]>): digest is NonNullable<Message["digest"]> & { files: DigestFiles } {
  return Boolean(digest.files?.kept && !digest.files.truncated && (digest.files.putBack || Date.now() - digest.at <= KEPT_FILES_MS));
}

export function RedoStep({ onRedo, filesBack }: { onRedo: () => void; filesBack: boolean }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) return <button type="button" className={`${link} text-[12px]`} onClick={() => setConfirming(true)} data-testid="redo-step">{t("chat.redoStep")}</button>;
  return (
    <span className="flex flex-wrap items-center gap-x-2 text-[12px] text-ink-secondary">
      <span>{t(filesBack ? "chat.redoStepAgainConfirm" : "chat.redoStepConfirm")}</span>
      <button type="button" className={link} onClick={() => { setConfirming(false); onRedo(); }} data-testid="redo-step-confirm">{t("chat.redoStepYes")}</button>
      <button type="button" className={link} onClick={() => setConfirming(false)}>{t("files.cancel")}</button>
    </span>
  );
}

export const DigestChip = memoInLocale(function DigestChip({ message, canPutBack = false, onRedo }: { message: Message; canPutBack?: boolean; onRedo?: () => void }) {
  const [tracing, setTracing] = useState(false);
  const [putBackError, setPutBackError] = useState<string | null>(null);
  const digest = message.digest;
  if (!digest) return null;
  const files = digest.files ? digest.files.changed.length + digest.files.added.length + digest.files.deleted.length + (digest.files.truncated ?? 0) : null;
  const worked = digest.tools.length || digest.toolCalls || digest.toolsDropped || files || digest.memory.length || digest.memoryDropped;
  const tools = digest.toolCalls ?? `${digest.tools.reduce((n, tool) => n + tool.count, 0)}${digest.toolsDropped ? "+" : ""}`;
  const label = [
    digest.durationMs > 0 ? t("trace.workedFor", { duration: formatDuration(digest.durationMs) }) : null,
    worked ? t(WORK_KEY[files === null ? "noFiles" : one(files) ? "oneFile" : "files"][one(tools) ? "oneTool" : "tools"], { tools, files: files ?? 0 }) : null,
  ].filter(Boolean).join(" · ");
  if (!label) return null;
  return (
    <div className="flex flex-wrap items-center justify-start gap-x-3 gap-y-1" data-testid="digest-chip">
      <span
        title={message.text ?? t("chat.digestTitle")}
        className="ui-chip max-w-[min(520px,100%)] border border-hairline/40 bg-panel text-ink-secondary"
      >
        <ClipboardList size={12} />
        <span className="truncate">{label}</span>
        <button type="button" onClick={() => setTracing(true)} className="shrink-0 text-accent hover:underline" data-testid="view-trace">
          {t("trace.view")}
        </button>
      </span>
      {canPutBack && canRedoFiles(digest) && (
        <>
          <PutBackFiles botId={digest.botId} threadId={digest.threadId} turnId={digest.turnId} files={digest.files} onError={setPutBackError} />
          {onRedo && <RedoStep onRedo={onRedo} filesBack={digest.files.putBack === true} />}
        </>
      )}
      {canPutBack && putBackError && <span role="alert" className="text-[12px] text-ink-secondary">{putBackError}</span>}
      {tracing && <TraceDialog id={traceRootId(digest.threadId, digest.turnId)} at={digest.at} onClose={() => setTracing(false)} />}
    </div>
  );
});

const COMPACTION_CHIP = "max-w-[600px] rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[12px] text-ink-secondary";

export function CompactionChip({ message, onNewChat }: { message: Message; onNewChat?: () => void }) {
  if (message.importedCompaction) {
    return (
      <div role="separator" title={t("chat.importedCompactionHint")} data-testid="imported-compaction-divider" className="flex w-full items-center gap-3 py-1 text-[12px] text-ink-secondary">
        <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
        <span className="font-medium">{t("chat.importedCompactionTitle")}</span>
        <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
      </div>
    );
  }
  if (message.compaction?.fresh) {
    return (
      <div role="separator" data-testid="fresh-start-divider" className="flex w-full items-center gap-3 py-1 text-[12px] text-ink-secondary">
        <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
        <span className="text-center"><span className="font-medium">{t("chat.startFresh.divider")}</span> · {t("chat.startFresh.dividerHint")}</span>
        <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
      </div>
    );
  }
  const excerpts = message.compaction?.summary.startsWith(EXCERPT_SUMMARY_HEADER);
  const chip = message.compaction ? (
    <details className={COMPACTION_CHIP} data-testid="compaction-chip">
      <summary className="cursor-pointer font-medium">{t(excerpts ? "chat.compactionExcerptTitle" : "chat.compactionTitle")}</summary>
      <p className="mt-2">{t(excerpts ? "chat.compactionExcerptHint" : "chat.compactionHint")}</p>
      <p className="mt-2 whitespace-pre-wrap break-words">{message.compaction.summary}</p>
    </details>
  ) : message.engineCompaction ? (
    <div className={COMPACTION_CHIP} data-testid="engine-compaction-chip">
      <p className="font-medium">{t("chat.engineCompactionTitle")}</p>
      <p className="mt-1">{t("chat.engineCompactionHint")}</p>
    </div>
  ) : null;
  if (!chip || !onNewChat) return chip;
  return (
    <div>
      {chip}
      <p className="mt-1 flex flex-wrap items-center gap-x-2 px-3 text-[12px] text-ink-secondary" data-testid="new-chat-hint">
        {t("chat.newChatHint")}
        <button type="button" onClick={onNewChat} className="font-medium text-accent hover:underline">{t("chat.newChatHintButton")}</button>
      </p>
    </div>
  );
}
