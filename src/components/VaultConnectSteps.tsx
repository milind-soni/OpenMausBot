import { useId, useState, type ReactNode } from "react";
import { Check, ChevronRight, ExternalLink } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { useSettingsPlace } from "./settings/settings-place";

/** What connecting a password manager does and does not do, said before anything is asked for. */
export function ConnectPromises({ lines }: { lines: readonly string[] }) {
  return (
    <ul className="flex flex-col gap-1.5" data-connect-promises="">
      {lines.map((line) => (
        <li key={line} className="flex items-start gap-2 text-[13px] leading-[18px] text-ink">
          <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
          <span className="min-w-0">{line}</span>
        </li>
      ))}
    </ul>
  );
}

/** Where what is pasted is kept, for a promise's line: this computer in a sentence's own words, any other place by name. */
export function useKeptOn(): <Here extends Parameters<typeof t>[0], There extends Parameters<typeof t>[0]>(here: Here, there: There) => string {
  const place = useSettingsPlace();
  const here = place.kind === "computer" && place.name === t("rail.thisComputer");
  return (onThisComputer, onPlace) => (here ? t(onThisComputer) : t(onPlace, { place: place.name }));
}

export function ConnectSteps({ children }: { children: ReactNode }) {
  return <ol className="flex flex-col gap-4" data-connect-steps="">{children}</ol>;
}

export function ConnectStep({ number, title, line, children }: { number: number; title: string; line?: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex items-start gap-3" data-connect-step={number}>
      <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-control text-[12px] font-medium leading-4 tabular-nums text-ink-secondary">{number}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-[13px] font-medium leading-5 text-ink">{title}</span>
          {line && <span className="text-[12px] leading-4 text-ink-secondary">{line}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

/** Whether a typed server address is one a browser can open. */
export function webAddress(url: string): boolean {
  try { return ["https:", "http:"].includes(new URL(url).protocol); }
  catch { return false; }
}

/** Opens the password manager's own page in the browser; the dialog stays open behind it. */
export function OpenInBrowser({ label, url, disabled = false }: { label: string; url: string; disabled?: boolean }) {
  return (
    <button type="button" className="ui-button gap-1.5 self-start" disabled={disabled} data-connect-open={url}
      onClick={() => { void openExternalLink(url).catch(() => {}); }}>
      {label}<ExternalLink size={12} aria-hidden="true" />
    </button>
  );
}

export function HowThisWorks({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col gap-2" data-connect-how="">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
        className="flex cursor-pointer items-center gap-1 self-start rounded-md text-[12px] leading-4 text-ink-secondary hover:text-ink">
        <ChevronRight size={12} aria-hidden="true" className={open ? "rotate-90" : "rtl:rotate-180"} />
        {t("settings.vault.connect.howItWorks")}
      </button>
      <div id={id} hidden={!open} className="flex flex-col gap-2 text-[12px] leading-4 text-ink-secondary">{children}</div>
    </div>
  );
}
