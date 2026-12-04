import { useEffect, useState } from "react";
import { House, Loader2 } from "lucide-react";
import { makeHome } from "@/lib/places";
import { t } from "@/lib/i18n";
import { ConfirmDialog } from "./ConfirmDialog";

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

/** Under a server's row in Your computers: Make … my home, the rail menu's own move, asked once more with what it does
 * and how to go back, since this computer stops running bots of its own. */
export function MakeHomeLine({ id, name }: { id: string; name: string }) {
  const [asking, setAsking] = useState(false);
  const [moving, setMoving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const move = () => {
    setMoving(true); setSaid(null);
    void makeHome(id).then((outcome) => {
      setMoving(false);
      setAsking(false);
      if (outcome !== true) setSaid(outcome);
    });
  };
  return (
    <div data-make-home={id} className="ms-11 mt-2 flex flex-col items-start gap-2">
      <p className="text-[12px] leading-4 text-ink-secondary">{t("rail.makeHomeSub", { name })}</p>
      <button type="button" className="ui-button" data-make-home-start="" disabled={moving} onClick={() => setAsking(true)}>
        <House size={13} aria-hidden="true" />
        {t("rail.makeHome", { name })}
      </button>
      {said && <p role="alert" className="text-[12px] leading-4 text-danger">{said}</p>}
      <ConfirmDialog open={asking} tone="neutral" icon={moving ? <Loader2 size={18} className="animate-spin motion-reduce:animate-none" /> : <House size={18} />}
        title={t("rail.makeHome", { name })} confirmLabel={t("servers.makeHomeConfirm")} pending={moving}
        body={<>{t("rail.makeHomeSub", { name })} {t("servers.makeHomeAfter", { name })}</>}
        onCancel={() => { if (!moving) setAsking(false); }} onConfirm={move} />
    </div>
  );
}
