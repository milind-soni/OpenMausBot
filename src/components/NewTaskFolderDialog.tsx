import { useEffect, useId, useRef, useState } from "react";
import { useStoreDispatch } from "@/state/store-select";
import { createPortal } from "react-dom";
import { FolderOpen } from "lucide-react";
import { type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { useModalDialog } from "@/hooks/use-modal-dialog";

/** A pin is chosen while creating a thread, never by moving the working directory of an existing provider session. */
export function NewTaskFolderDialog({ bot, onClose, onReturnFocus }: { bot: Bot; onClose: () => void; onReturnFocus?: () => void }) {
  const dispatch = useStoreDispatch();
  const [cwd, setCwd] = useState(bot.cwd ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const pickFolder = window.ogb?.remoteClient?.active ? undefined : window.ogb?.pickFolder;
  const close = () => { if (!pending.current) onClose(); };
  useModalDialog(dialog, close);
  const returnFocus = useRef(onReturnFocus);
  returnFocus.current = onReturnFocus;
  useEffect(() => () => { returnFocus.current?.(); }, []);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (saving) dialog.current?.focus();
    else if (error) input.current?.focus();
  }, [saving, error]);

  return createPortal(<div data-thread-overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
    onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div ref={dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-label={t("task.folder.new")} aria-busy={saving || undefined}
      className="w-full max-w-[440px] rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold"><FolderOpen size={16} />{t("task.folder.new")}</h2>
      <p id="new-task-folder-description" className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{t("task.folder.detail")}</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!cwd.trim() || pending.current) return;
        pending.current = true;
        setSaving(true);
        setError(null);
        const currentProject = bot.tasks?.find((task) => task.threadId === bot.threadId)?.projectId;
        const projectId = bot.projects?.find((project) => project.id === currentProject)?.id;
        dispatch({ type: "newTask", botId: bot.id, projectId, cwd: cwd.trim(), onCreated: onClose,
          onError: (message) => { pending.current = false; setSaving(false); setError(message); } });
      }}>
        <label htmlFor={inputId} className="mt-4 block text-[12px] text-ink-secondary">{t("task.folder.path")}</label>
        <div className="mt-1 flex items-center gap-2">
          <input id={inputId} ref={input} value={cwd} disabled={saving} aria-describedby="new-task-folder-description" autoComplete="off" spellCheck={false}
            onChange={(event) => { setCwd(event.target.value); setError(null); }} placeholder={t("task.folder.placeholder")}
            className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 font-mono text-[13px] text-ink focus:border-focus focus:outline-none" />
          {pickFolder && (
            <button type="button" disabled={saving} aria-label={t("botAccess.folder.choose")} title={t("botAccess.folder.choose")}
              onClick={() => void pickFolder(cwd.trim() || undefined).then((chosen) => {
                if (!chosen) return;
                setCwd(chosen);
                setError(null);
                input.current?.focus();
              })}
              className="flex shrink-0 items-center justify-center rounded-lg border border-hairline/50 bg-control p-2 text-ink hover:bg-raised-hover focus:border-focus focus:outline-none disabled:opacity-40">
              <FolderOpen size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={close} className="rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised disabled:opacity-40">{t("common.cancel")}</button>
          <button type="submit" disabled={saving || !cwd.trim()} className="rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-white disabled:opacity-40">{t(saving ? "task.folder.creating" : "task.newShort")}</button>
        </div>
      </form>
    </div>
  </div>, document.body);
}
