import { Bold, Code, Heading2, Italic, Link as LinkIcon, List, ListChecks, ListOrdered } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { applyMarkdownFormat, changedRange, previewSource, type MarkdownFormat } from "@/lib/markdown-format";
import { ChatMarkdown } from "./ChatMarkdown";
import { Segmented } from "./SettingsPrimitives";

const ACTIONS = [
  { format: "bold", label: "markdownEditor.bold", icon: Bold, shortcut: "b" },
  { format: "italic", label: "markdownEditor.italic", icon: Italic, shortcut: "i" },
  { format: "heading", label: "markdownEditor.heading", icon: Heading2 },
  { format: "bullet", label: "markdownEditor.bulletList", icon: List },
  { format: "numbered", label: "markdownEditor.numberedList", icon: ListOrdered },
  { format: "checklist", label: "markdownEditor.checklist", icon: ListChecks },
  { format: "link", label: "markdownEditor.link", icon: LinkIcon },
  { format: "code", label: "markdownEditor.code", icon: Code },
] as const satisfies ReadonlyArray<{ format: MarkdownFormat; label: string; icon: unknown; shortcut?: string }>;

const MAX_DRAWN_CHARS = 200_000;

type Mode = "edit" | "preview";

/** Security: the text is drawn by ChatMarkdown with no message context, so paths written in it stay plain text. */
export function MarkdownView({ text, className }: { text: string; className?: string }) {
  if (text.length > MAX_DRAWN_CHARS) {
    return <pre dir="auto" className={cn("whitespace-pre-wrap break-words rounded-xl bg-inset p-3.5 font-mono text-[13px] leading-[1.6] text-ink", className)}>{text}</pre>;
  }
  return (
    <div dir="auto" className={cn("rounded-xl bg-inset p-3.5 text-[13px] leading-[1.6] text-ink", className)}>
      {text.trim() === "" ? <p className="text-ink-tertiary">{t("markdownEditor.emptyPreview")}</p> : <ChatMarkdown text={previewSource(text)} />}
    </div>
  );
}

export function MarkdownEditor({ value, onChange, onSave, ariaLabel, disabled = false }: {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const [mode, setMode] = useState<Mode>("edit");
  const area = useRef<HTMLTextAreaElement>(null);
  const pendingSelection = useRef<{ text: string; start: number; end: number } | null>(null);

  useLayoutEffect(() => {
    const el = area.current;
    const pending = pendingSelection.current;
    if (!el || !pending) return;
    pendingSelection.current = null;
    if (el.value === pending.text) el.setSelectionRange(pending.start, pending.end);
  }, [value]);

  const format = (kind: MarkdownFormat) => {
    const el = area.current;
    if (!el || disabled) return;
    const next = applyMarkdownFormat(el.value, el.selectionStart, el.selectionEnd, kind);
    const { from, to, insert } = changedRange(el.value, next.text);
    pendingSelection.current = { text: next.text, start: next.start, end: next.end };
    el.focus();
    el.setSelectionRange(from, to);
    // Typing the change through the browser keeps Undo working; where it cannot, the value is set directly.
    const typed = insert === "" ? document.execCommand?.("delete") : document.execCommand?.("insertText", false, insert);
    if (!typed) onChange(next.text);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    if (key === "s" && (event.metaKey || event.ctrlKey) && onSave) {
      event.preventDefault();
      if (!disabled) onSave();
      return;
    }
    if (mode !== "edit" || !(isMacPlatform() ? event.metaKey : event.ctrlKey)) return;
    const action = ACTIONS.find((item) => "shortcut" in item && item.shortcut === key);
    if (!action) return;
    event.preventDefault();
    format(action.format);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5" onKeyDown={onKeyDown}>
      <div className="flex flex-wrap items-center gap-1">
        <div role="toolbar" aria-label={t("markdownEditor.toolbar")} className="flex items-center gap-0.5">
          {ACTIONS.map(({ format: kind, label, icon: Icon }) => (
            <button
              key={kind}
              type="button"
              className="ui-icon-button"
              aria-label={t(label)}
              title={t(label)}
              disabled={disabled || mode === "preview"}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => format(kind)}
            >
              <Icon size={16} aria-hidden="true" />
            </button>
          ))}
        </div>
        <div className="ms-auto">
          <Segmented<Mode>
            value={mode}
            label={t("markdownEditor.view")}
            disabled={disabled}
            onChange={setMode}
            options={[{ value: "edit", label: t("markdownEditor.edit") }, { value: "preview", label: t("markdownEditor.preview") }]}
          />
        </div>
      </div>
      <textarea
        ref={area}
        dir="auto"
        value={value}
        hidden={mode === "preview"}
        readOnly={disabled}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[220px] flex-1 resize-none rounded-xl border border-hairline bg-inset p-3.5 font-mono text-[13px] leading-[1.6] text-ink outline-none focus:border-focus"
      />
      {mode === "preview" && <MarkdownView text={value} className="min-h-[220px] flex-1 overflow-auto" />}
    </div>
  );
}
