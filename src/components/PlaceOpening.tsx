import { useEffect, useState, type CSSProperties } from "react";
import { ArrowLeft } from "lucide-react";
import { t } from "@/lib/i18n";
import { computerName, type RailPlace } from "@/lib/places";
import { formatElapsed } from "@/lib/working-time";
import { PlaceMark } from "./PlaceMark";

const nameOf = (place: RailPlace) => place.kind === "computer" ? computerName(place) : place.name;

export function PlaceOpening({ place, waking, back, open, top, style }: {
  place: RailPlace;
  waking: boolean;
  back?: RailPlace;
  open(place: RailPlace): void;
  top?: number;
  style?: CSSProperties;
}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => setElapsed(performance.now() - start), 1000);
    return () => clearInterval(timer);
  }, []);
  const name = nameOf(place);
  const status = place.restoring ? t("rail.restoring") : waking
    ? place.kind === "team" ? t("native.splash.wakingNamed", { name }) : t("homeScreen.waking")
    : t("homeScreen.openingNamed", { name });
  return <div data-rail-veil className="fixed inset-0 z-40 flex overflow-hidden bg-app text-ink"
    style={{ ...style, top: top ?? 0, left: top === undefined ? "2.25rem" : 0 }}>
    <div aria-hidden="true" className="hidden w-60 shrink-0 flex-col gap-5 border-r border-edge bg-panel p-4 md:flex">
      <div className="flex items-center gap-2">
        <PlaceMark place={place} />
        <span className="min-w-0 truncate text-[13px] font-medium">{name}</span>
      </div>
      <div className="h-7 rounded-lg bg-ink/[0.04]" />
      {[68, 50, 76, 57, 64].map(width => <div key={width} className="flex items-center gap-2">
        <div className="size-6 shrink-0 rounded-full bg-ink/[0.05]" />
        <div className="h-2 rounded-full bg-ink/[0.05]" style={{ width: width + "%" }} />
      </div>)}
    </div>
    <div className="flex min-w-0 flex-1 items-center justify-center px-6 text-center">
      <div className="place-opening flex w-full max-w-sm flex-col items-center gap-4">
        <PlaceMark place={place} size={48} />
        <div role="status" className="max-w-full line-clamp-2 break-words text-[16px] font-medium">{status}</div>
        <div aria-hidden="true" className="h-1 w-40 overflow-hidden rounded-full bg-ink/[0.08]">
          <div className="place-opening-progress h-full w-1/3 rounded-full bg-accent" />
        </div>
        <div className="min-h-5 text-[13px] text-ink-secondary tabular-nums">
          {elapsed >= 10000 && <span>{t("cloudWork.longer")} </span>}
          {elapsed > 0 && <span aria-hidden="true">{formatElapsed(elapsed)}</span>}
        </div>
        <div className="h-8 max-w-full" style={{ WebkitAppRegion: "no-drag" } as CSSProperties}>
          {back && elapsed > 0 && <button type="button" data-rail-back className="ui-button ui-button-sm max-w-full gap-1.5" onClick={() => open(back)}>
            <ArrowLeft size={14} aria-hidden="true" className="shrink-0 rtl:rotate-180" />
            <span className="truncate">{t("pair.backTo", { place: nameOf(back) })}</span>
          </button>}
        </div>
      </div>
    </div>
  </div>;
}
