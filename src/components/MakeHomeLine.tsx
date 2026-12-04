import { useEffect, useState } from "react";
import { House, Loader2 } from "lucide-react";
import { makeHome } from "@/lib/places";
import { t } from "@/lib/i18n";

/** The servers main offers Make … my home for now, by id; read again when the places change. */
export function useHomeOffers(): readonly string[] {
  const workspaces = window.ogb?.workspaces;
  const [offers, setOffers] = useState<string[]>([]);
  useEffect(() => {
    if (!workspaces?.homeOffers) return;
    let alive = true;
    const read = () => void workspaces.homeOffers!().then((ids) => { if (alive) setOffers(Array.isArray(ids) ? ids : []); }).catch(() => {});
    read();
    const off = workspaces.onChanged?.(read);
    return () => { alive = false; off?.(); };
  }, [workspaces]);
  return offers;
}

/** Under a server's row in Your computers: Make … my home, the rail menu's own one-tap move, with what it does and how
 * to go back said beside it. */
export function MakeHomeLine({ id, name }: { id: string; name: string }) {
  const [moving, setMoving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const move = () => {
    setMoving(true); setSaid(null);
    void makeHome(id).then((outcome) => {
      setMoving(false);
      if (outcome !== true) setSaid(outcome);
    });
  };
  return (
    <div data-make-home={id} className="ms-11 mt-2 flex flex-col gap-1.5">
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-[12px] leading-4 text-ink-secondary">{t("rail.makeHomeSub", { name })} {t("servers.makeHomeAfter", { name })}</p>
        <button type="button" className="ui-button shrink-0" data-make-home-start="" disabled={moving} aria-busy={moving || undefined} onClick={move}>
          {moving ? <Loader2 size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <House size={13} aria-hidden="true" />}
          {t("rail.makeHome", { name })}
        </button>
      </div>
      {said && <p role="alert" className="text-[12px] leading-4 text-danger">{said}</p>}
    </div>
  );
}
