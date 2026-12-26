import type { ReactNode, Ref } from "react";
import { ArrowLeft } from "lucide-react";

import { useCaptionChrome, useDesktopCapabilities, windowFramed } from "@/components/DesktopCapabilities";
import { cn } from "@/lib/cn";

// The page a Tools entry opens in place of the chat (Automations and its calendar, Published apps): one header with
// Back, the title and the page's own controls, over the page's body.

export const TOOL_PAGE_TITLE = "me-1 min-w-0 truncate text-[17px] font-semibold tracking-tight text-ink";

export function ToolPage({ label, children }: { label?: string; children: ReactNode }) {
  return <main aria-label={label} className="flex h-full min-w-0 flex-1 flex-col bg-app animate-workspace-in">{children}</main>;
}

/** `besideSidebar` is false while the page has the whole window (the calendar), so the title clears the Mac or Linux
 * left window buttons instead of the phone's drawer button. */
export function ToolPageHeader({ backLabel, onBack, backRef, besideSidebar = true, children }: {
  backLabel: string;
  onBack: () => void;
  backRef?: Ref<HTMLButtonElement>;
  besideSidebar?: boolean;
  children: ReactNode;
}) {
  const { capabilities } = useDesktopCapabilities();
  const { dragProps, noDragStyle, linuxCsd, captionLeft } = useCaptionChrome();
  const macInset = capabilities.windowChrome === "mac-inset";
  const leftInset = linuxCsd && !besideSidebar && captionLeft > 0 ? captionLeft : 0;
  const headerStyle = leftInset ? { ...dragProps.style, paddingLeft: leftInset } : dragProps.style;
  return (
    <header
      {...dragProps}
      style={headerStyle}
      className={cn("shrink-0 border-b border-hairline/35 bg-app py-3 pr-4", macInset && !windowFramed(capabilities) && !besideSidebar ? "pl-[86px]" : besideSidebar ? "pl-12 md:pl-4" : "pl-4")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" ref={backRef} onClick={onBack} aria-label={backLabel} title={backLabel} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink" style={noDragStyle}><ArrowLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" /></button>
        {children}
      </div>
    </header>
  );
}

export function ToolPageActions({ children }: { children: ReactNode }) {
  const { noDragStyle } = useCaptionChrome();
  return <div className="ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 sm:gap-3" style={noDragStyle}>{children}</div>;
}
