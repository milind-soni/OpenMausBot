import type { ReactNode, RefObject } from "react";
import { t } from "@/lib/i18n";
import { Layer } from "../Layer";

/** On the level of Settings, like every window of the app: of two, the one opened later is in front. Settings, a new Cloud
 * or a new bot can be asked for from the app's menu while this one is open. */
export function FinderWindow({ dialog, expanded, onClose, children }: {
  dialog: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Layer modal>
      <div
        data-thread-overlay
        className="ui-scrim fixed inset-0 z-50 flex items-center justify-center [-webkit-app-region:no-drag]"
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
          className="ui-modal relative flex h-dvh w-full overflow-hidden bg-app text-ink shadow-2xl outline-none max-md:!rounded-none md:data-[expanded=false]:h-[min(86dvh,920px)] md:data-[expanded=false]:w-[min(93vw,1320px)] data-[expanded=true]:!rounded-none"
        >
          {children}
        </div>
      </div>
    </Layer>
  );
}
