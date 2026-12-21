import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";

export interface PromptPreviewData {
  sections: Array<{ id: string; label: string; text: string; bytes: number }>;
  totalBytes: number;
  approxTokens: number;
  delivery?: "system" | "user";
  note: string;
}

export function PromptPreview({
  data,
  error,
  open,
  onToggle,
}: {
  data: PromptPreviewData | null;
  error?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rounded-xl bg-card p-4">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="text-[15px] font-medium text-ink">
          {data
            ? t("botOverview.promptPreviewCount", { bytes: data.totalBytes.toLocaleString(intlLocale()), tokens: data.approxTokens.toLocaleString(intlLocale()) })
            : t("botOverview.promptPreview")}
        </span>
        <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform", open && "rotate-180")} />
      </button>

      {data?.delivery && (
        <div className="mt-1 text-[12px] text-ink-secondary">
          {t(data.delivery === "user" ? "botOverview.promptDeliveryUser" : "botOverview.promptDeliverySystem")}
        </div>
      )}

      {open && !data && error && (
        <div className="mt-3 text-[13px] text-ink-secondary">{t("botOverview.promptError")}</div>
      )}

      {open && !data && !error && <div className="mt-3 text-[13px] text-ink-secondary">{t("botOverview.loading")}</div>}

      {open && data && (
        <div className="mt-3 flex flex-col gap-2">
          {data.sections.map((section) => (
            <details key={section.id} className="rounded-lg border border-hairline/40 bg-inset px-3 py-2">
              <summary className="flex cursor-pointer items-center justify-between gap-3 text-[13px] text-ink">
                <span>{section.label}</span>
                <span className="shrink-0 tabular-nums text-ink-secondary">{t("botOverview.bytes", { count: section.bytes.toLocaleString(intlLocale()) })}</span>
              </summary>
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink">
                {section.text}
              </pre>
            </details>
          ))}
          {data.note && <div className="text-[11px] text-ink-secondary">{data.note}</div>}
        </div>
      )}
    </div>
  );
}
