import { JobMemory } from "@/components/workflows/JobMemory";
import { useEffect, useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from "react";
import { X } from "lucide-react";

import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { MEMORY_INDEX, saveMemoryDoc, saveThreadNotes } from "@/lib/memory";
import { imeComposing } from "@/lib/send-key";
import { soulPatchFor, utf8Bytes } from "@/lib/soul";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { splitMemoryHead } from "../bot-panel/memory-notes";
import { MemoryText } from "../bot-panel/MemoryText";
import { useMemoryDoc } from "../bot-panel/use-memory-doc";
import { useTeamMemoryEntries } from "../conversation-share/conversation-share";
import { SoulField } from "../SoulField";
import type { BotPageContext } from "./BotPanelHome";
import { WIDE_FIELD } from "./look";
import { PanelRow, ROW_BUTTON, RowGroup, RowNote, StillRow, WRITING_FIELD } from "./PanelRows";

function GrowingField({ value, className, ...props }: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> & { value: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = `${field.current.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={field} dir="auto" value={value} {...props} className={cn(WRITING_FIELD, className)} />;
}

function Soul({ bot, derived }: BotPageContext) {
  const [draft, setDraft] = useState(bot.soul ?? "");
  useEffect(() => setDraft(bot.soul ?? ""), [bot.id, bot.soul]);
  const limit = BOT_PROFILE_LIMITS.soul, bytes = utf8Bytes(draft), over = bytes > limit, count = (value: number) => value.toLocaleString(intlLocale());
  return (
    <div className="flex flex-col gap-1">
      <GrowingField value={draft} aria-label={t("botSettings.simple.instructions")} aria-invalid={over || undefined} data-bot-soul="" className="min-h-36"
        placeholder={t("botSettings.simple.instructionsPlaceholder", { name: bot.name })}
        onChange={(event) => {
          setDraft(event.target.value);
          const patch = soulPatchFor(event.target.value, limit);
          if (patch) derived.patch(patch);
        }} />
      {over && <RowNote wrong>{t("botIdentity.soul.bytesOver", { bytes: count(bytes), limit: count(limit) })}</RowNote>}
    </div>
  );
}

function Job({ bot, derived }: BotPageContext) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft !== null && draft.trim() !== bot.title.trim()) derived.patch({ title: draft.trim() });
    setDraft(null);
  };
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => () => latest.current(), []);
  return (
    <RowGroup label={t("botSettings.simple.job")}>
      <input data-bot-job="" dir="auto" value={draft ?? bot.title} placeholder={t("botSettings.simple.jobPlaceholder")} aria-label={t("botSettings.simple.job")} maxLength={BOT_PROFILE_LIMITS.title} className={WIDE_FIELD}
        onChange={(event) => setDraft(event.target.value)} onBlur={save}
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) return;
          if (event.key === "Enter") { event.preventDefault(); save(); }
          if (event.key !== "Escape" || draft === null) return;
          event.preventDefault();
          event.stopPropagation();
          setDraft(null);
        }} />
    </RowGroup>
  );
}

export function InstructionsPage(context: BotPageContext) {
  const { bot, derived, reach } = context;
  return (
    <>
      {reach.admin && bot.soulDrift
        ? <SoulField bot={bot} onPatch={derived.patch} simple={{ label: t("botSettings.simple.instructions"), placeholder: t("botSettings.simple.instructionsPlaceholder", { name: bot.name }) }} />
        : <Soul {...context} />}
      {/* The title has its own field only while the description is what stands under the name. */}
      {bot.description.trim() && <Job {...context} />}
    </>
  );
}

const NOTES = cn(WRITING_FIELD, "min-h-20");

export function MemoryPage({ bot }: BotPageContext) {
  const memory = useMemoryDoc(bot);
  /** The head of each version of the file this page saved against, by the version's hash. */
  const heads = useRef(new Map<string, string>());
  const on = bot.memoryEnabled !== false;
  const team = useTeamMemoryEntries(bot.id, memory.mine && on && !bot.defaultBot?.person, memory.docs);
  if (!on) return <RowNote>{t("botPanel.library.memoryOff", { name: bot.name })}</RowNote>;
  if (memory.error) return <div><RowNote wrong>{t("botPanel.library.memoryError")}</RowNote><PanelRow label={t("common.tryAgain")} opens={false} onClick={() => void memory.reload()} /></div>;
  const index = memory.docs?.find((doc) => doc.path === MEMORY_INDEX);
  if (!index) return null;
  const { head, notes } = splitMemoryHead(index.text), thread = memory.thread;
  const save = async (text: string, hash: string) => {
    const ownHead = heads.current.get(hash) ?? head;
    const saved = await saveMemoryDoc(bot.id, MEMORY_INDEX, ownHead + text, hash, memory.mine);
    if (saved.ok) {
      heads.current.set(saved.doc.hash, ownHead);
      return { ...saved, doc: { ...saved.doc, text } };
    }
    const now = splitMemoryHead(saved.current);
    heads.current.set(saved.currentHash, now.head);
    return { ...saved, current: now.notes };
  };
  return (
    <div key={`${bot.id}:${bot.threadId}`} data-panel-memory="" className="flex flex-col gap-6">
      <JobMemory botId={bot.id} reload={memory.reload}/>
      {thread && (thread.scoped || thread.text.trim()) && (
        <MemoryText field={NOTES} attr="thread" label={t("memoryPage.thisThread")} doc={thread} placeholder={t("memoryPage.empty")} save={(text, hash) => saveThreadNotes(bot.id, bot.threadId, text, hash)} />
      )}
      <MemoryText field={NOTES} attr="everywhere" label={t("botPanel.memory.mine")} doc={{ ...index, text: notes }} placeholder={t("memoryPage.empty")} save={save} />
      {memory.mine && memory.docs!.filter((doc) => doc.path !== MEMORY_INDEX).map((doc) => (
        <MemoryText key={doc.path} field={NOTES} attr={doc.path} label={doc.path.replace(/^memory\//, "").replace(/\.md$/, "")} doc={doc} placeholder={t("memoryPage.empty")} save={(text, hash) => saveMemoryDoc(bot.id, doc.path, text, hash, true)} />
      ))}
      {team.entries.length > 0 && (
        <RowGroup label={t("botPanel.memory.shared", { name: bot.name })}>
          {team.entries.map((entry) => (
            <StillRow key={entry.id} label={entry.text} whole line={entry.yours ? t("botPanel.memory.savedByYou") : undefined} data-bot-item={`memory:${entry.id}`}>
              <button type="button" aria-label={t("botPanel.memory.forget")} title={t("botPanel.memory.forget")} onClick={() => void team.remove(entry.id)} className={ROW_BUTTON}><X size={16} aria-hidden="true" /></button>
            </StillRow>
          ))}
        </RowGroup>
      )}
    </div>
  );
}
