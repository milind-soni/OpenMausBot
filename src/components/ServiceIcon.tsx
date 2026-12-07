import { useState } from "react";
import { bundledLogo, faviconUrl, inkMark, lightTile, tileColour, type AppIconCard } from "@/lib/app-marks";
import type { AppLogo } from "@/lib/app-logos";
import { cn } from "@/lib/cn";
import { useRemoteIcons } from "@/lib/privacy-switches";

/** One connectable app as the Apps catalog lists it. */
export interface ToolkitCard {
  slug: string;
  label: string;
  blurb: string;
  logo: string | null;
  noAuth?: boolean;
  domain: string | null;
  categories?: string[];
}

export type IconCard = Pick<ToolkitCard, "logo" | "domain" | "label"> & { slug?: string | null };

/** The remote pictures an app's icon may try, in order: none while usage data is off, or when its mark ships with the app. */
export function remoteIconSources(card: IconCard, remote: boolean): string[] {
  if (!remote || bundledLogo(card)) return [];
  return [card.logo, card.domain ? faviconUrl(card.domain) : null].filter((src): src is string => Boolean(src));
}

export function AppMark({ logo, className }: { logo: AppLogo; className?: string }) {
  const ink = inkMark(logo);
  return (
    <span data-app-mark="" className={cn("flex items-center justify-center", ink && "text-ink", className)}>
      <svg viewBox="0 0 24 24" aria-hidden="true" className="size-[78%]"><path d={logo.path} fill={ink ? "currentColor" : `#${logo.hex}`} /></svg>
    </span>
  );
}

export function LetterTile({ card, className }: { card: AppIconCard; className?: string }) {
  const colour = tileColour(card);
  return (
    <span data-letter-tile="" aria-hidden="true" style={{ backgroundColor: `#${colour}` }}
      className={cn("flex items-center justify-center font-semibold", lightTile(colour) ? "text-neutral-900" : "text-white", className)}>
      {card.label.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** An app's own mark when it ships with the app; else, while usage data is on, its logo, then its site's favicon; else
 * its initial on a tile in its colour. */
export function ServiceIcon({ card, className = "size-11" }: { card: IconCard; className?: string }) {
  const remote = useRemoteIcons();
  const logo = bundledLogo(card);
  const sources = remoteIconSources(card, remote);
  const [failed, setFailed] = useState(0);
  if (logo) return <AppMark logo={logo} className={cn("rounded-xl", className)} />;
  const src = sources[failed];
  if (src) {
    return <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" className={cn("rounded-xl object-contain", className)} onError={() => setFailed((count) => count + 1)} />;
  }
  return <LetterTile card={card} className={cn("rounded-xl text-[15px]", className)} />;
}
