import { useEffect, useRef, useState } from "react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";

export type QuickPromptKind =
  | { kind: "new-skill" }
  | { kind: "paste-link" }
  | { kind: "link-folder" };

export function FinderQuickPrompt({
  prompt,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  prompt: QuickPromptKind;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (value: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const [value, setValue] = useState("");
  useModalDialog(dialogRef, () => { if (!busy) onClose(); });
  useEffect(() => { inputRef.current?.focus(); }, []);

  const title = prompt.kind === "new-skill"
    ? t("skillsFinder.prompt.newSkillTitle")
    : prompt.kind === "paste-link"
      ? t("skillsFinder.prompt.pasteLinkTitle")
      : t("skillsFinder.prompt.linkFolderTitle");

  const placeholder = prompt.kind === "new-skill"
    ? t("skillsFinder.prompt.newSkillPlaceholder")
    : prompt.kind === "paste-link"
      ? t("skillsFinder.prompt.pasteLinkPlaceholder")
      : t("skillsFinder.prompt.linkFolderPlaceholder");

  const submitLabel = prompt.kind === "new-skill"
    ? t("skillsFinder.prompt.create")
    : prompt.kind === "paste-link"
      ? t("skills.import.button")
      : t("skillsFinder.prompt.link");

  return (
    <div
      className="ui-scrim fixed inset-0 z-[90] flex items-center justify-center p-6"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="finder-quick-prompt-title"
        className="ui-modal flex w-full max-w-md flex-col p-5"
      >
        <h2 id="finder-quick-prompt-title" className="text-[17px] font-semibold text-ink">{title}</h2>
        <form
          className="mt-3 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && value.trim()) onSubmit(value.trim());
          }}
        >
          {prompt.kind === "paste-link" ? (
            <textarea
              ref={inputRef as React.RefObject<HTMLTextAreaElement>}
              dir="auto"
              rows={3}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={placeholder}
              aria-label={title}
              onKeyDown={(e) => {
                if (imeComposing(e.nativeEvent)) return;
                if (e.key === "Enter" && !e.shiftKey && !value.includes("\n")) {
                  e.preventDefault();
                  if (!busy && value.trim()) onSubmit(value.trim());
                }
              }}
              className="w-full resize-none rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus"
            />
          ) : (
            <input
              ref={inputRef as React.RefObject<HTMLInputElement>}
              dir="auto"
              value={value}
              onChange={(e) => setValue(prompt.kind === "new-skill" ? e.target.value.toLowerCase().replace(/\s+/g, "-") : e.target.value)}
              placeholder={placeholder}
              aria-label={title}
              onKeyDown={(e) => {
                if (e.key === "Enter" && imeComposing(e.nativeEvent)) e.preventDefault();
              }}
              className="h-9 w-full rounded-lg border border-hairline bg-inset px-3 font-mono text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus"
            />
          )}
          {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={onClose} className="ui-button">
              {t("common.cancel")}
            </button>
            <button type="submit" disabled={busy || !value.trim()} className="ui-button ui-button-primary">
              {busy ? t("skills.import.importing") : submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
