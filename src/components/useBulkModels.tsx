import { lazy, Suspense, useState } from "react";
import { Layers } from "lucide-react";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";

const BulkModels = lazy(() => import("./BulkModels"));

export function useBulkModels(botId?: string) {
  const [open, setOpen] = useState(false);
  const allowed = useOwnerOrAdmin() === true && (typeof window === "undefined" || !window.ogb?.remoteClient?.active);
  return {
    entry: (close?: () => void, className = "text-[13px] text-ink-secondary hover:text-ink") =>
      !allowed || (botId && isPlaceId(botId)) ? null :
        <button type="button" role={close ? "menuitem" : undefined} data-menu-row={close ? "" : undefined} className={className} onClick={() => { close?.(); setOpen(true); }}>
          <Layers aria-hidden="true" size={15} className="me-1 inline" />{t("bulkModel.title")}
        </button>,
    dialog: allowed && open && <Suspense fallback={null}><BulkModels botId={botId} onClose={() => setOpen(false)} /></Suspense>,
  };
}
