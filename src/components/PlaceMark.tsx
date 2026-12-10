import { Laptop, UserRound } from "lucide-react";
import { cn } from "@/lib/cn";
import { cloudColor, cloudColorFill } from "@/lib/cloud-look";
import { placeInitials, type RailPlace } from "@/lib/places";

// A place's mark on its own, without the rail: the window's title, Settings and the phone's page draw it too, and none
// of them should load the rail (whose foot loads the account menu, which loads these pages again).

/** A place's tile on the rail: a small rounded square, so the rail stays as thin as it can (36px). */
export const TILE = 24;
/** A place's mark at any size: a rounded square, its corners in step with its size. */
export const tileRadius = (size: number) => Math.round(size * 0.3);

/** What a place's mark draws: its kind, its name's letters and its colour, faded while it is offline or has ended. */
type MarkedPlace = Pick<RailPlace, "kind" | "name" | "offline" | "ended"> & Partial<Pick<RailPlace, "named">> & { color: unknown };

export function PlaceMark({ place, size = TILE }: { place: MarkedPlace; size?: number }) {
  const color = cloudColor(place.color);
  return <span aria-hidden="true" data-rail-offline={place.offline ? "" : undefined} data-rail-ended={place.ended ? "" : undefined}
    className={cn("grid shrink-0 place-items-center font-semibold leading-none", color ? "text-white" : "bg-card text-ink", (place.offline || place.ended) && "opacity-55 grayscale")}
    style={{ width: size, height: size, borderRadius: tileRadius(size), fontSize: Math.round(size * 0.4), ...(color ? { background: cloudColorFill(color) } : {}) }}>
    {place.kind === "computer" && !place.named ? <Laptop size={Math.round(size * 0.46)} /> : place.kind === "account" ? <UserRound size={Math.round(size * 0.5)} /> : placeInitials(place.name)}
  </span>;
}
