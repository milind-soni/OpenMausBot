import type { CSSProperties, ReactNode, RefObject } from "react";
import { windowBarHeight } from "@/lib/glass-popup";
import { t } from "@/lib/i18n";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { Layer } from "../Layer";
import { WindowCaptionButtons } from "../WindowCaptionButtons";

/** On the level of Settings, like every window of the app: of two, the one opened later is in front. Settings, a new Cloud
 * or a new bot can be asked for from the app's menu while this one is open.
 * Where it fills the window, on a phone or maximized, its own buttons stay in reach: it starts under the desktop app's top
 * bar and beside its rail of places, and keeps clear of a phone's status bar and home indicator. */
export function FinderWindow({ dialog, expanded, onClose, children }: {
  dialog: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { capabilities } = useDesktopCapabilities();
  const linuxCsd = capabilities.windowChrome === "linux-csd";
  return (
    <Layer modal>
      <div
        data-thread-overlay
        data-filled={expanded}
        // SAFETY: React passes custom properties through; CSSProperties just does not list them.
        style={{ "--window-bar": `${windowBarHeight(capabilities.windowChrome)}px` } as CSSProperties}
        className="ui-scrim fixed inset-0 z-50 flex items-center justify-center max-md:pl-[var(--rail-beside,0px)] max-md:pt-(--window-bar) data-[filled=true]:pl-[var(--rail-beside,0px)] data-[filled=true]:pt-(--window-bar) [-webkit-app-region:no-drag]"
        onMouseDown={(event) => {
          if (event.target !== event.currentTarget || event.button !== 0) return;
          event.preventDefault();
          onClose();
        }}
      >
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-label={t("skillsFinder.title")}
          tabIndex={-1}
          data-skills-finder=""
          data-expanded={expanded}
          onKeyDown={(event) => {
            if (event.currentTarget.contains(event.target as Node)) event.stopPropagation();
          }}
          className="ui-modal relative flex h-full w-full overflow-hidden bg-app text-ink shadow-2xl outline-none max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] data-[expanded=true]:pt-[env(safe-area-inset-top)] data-[expanded=true]:pb-[env(safe-area-inset-bottom)] max-md:!rounded-none md:data-[expanded=false]:h-[min(86dvh,920px)] md:data-[expanded=false]:w-[min(93vw,1320px)] data-[expanded=true]:!rounded-none"
        >
          {children}
        </div>
        <WindowCaptionButtons
          visible={linuxCsd && Boolean(window.ogb?.windowControls)}
          variant="linux-csd"
          layout={capabilities.windowControlsLayout}
          icons={capabilities.windowControlsIcons}
        />
      </div>
    </Layer>
  );
}
