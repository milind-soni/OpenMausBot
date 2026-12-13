import { useState } from "react";
import { bannerSrc, type BannerSummary } from "@/lib/place-banner";
import { useStoreSelector } from "@/state/store-select";

/** The workspace's banner picture (kept on its own server) at the top of the sidebar, or nothing: the place's colour
 * shows on its icon only, never as a wash over the list. A picture that won't load is not drawn. */
export function PlaceTop({ banner }: { banner: BannerSummary | null | undefined }) {
  const src = bannerSrc(banner);
  const [broken, setBroken] = useState<string | null>(null);
  const picture = src && src !== broken ? src : null;
  return picture && <div aria-hidden="true" data-place-banner className="place-banner pointer-events-none absolute inset-x-0 top-0">
    <img src={picture} alt="" draggable={false} onError={() => setBroken(picture)} />
  </div>;
}

/** The sidebar's own: this page's banner from its server's settings. */
export function PlaceTint() {
  return <PlaceTop banner={useStoreSelector((state) => state.config?.workspaceBanner)} />;
}
