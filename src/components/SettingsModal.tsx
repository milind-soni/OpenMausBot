import { useOnTeamPage } from "@/lib/team-page";
import { Layer } from "./Layer";
import { SettingsWindow } from "./settings/SettingsWindow";

/** `paged`: drawn as a page filling its host (the window's card) instead of a sheet over the window. */
export function SettingsModal({ paged = false }: { paged?: boolean }) {
  if (useOnTeamPage()) return null;
  return <Layer modal inline={paged}><SettingsWindow paged={paged} /></Layer>;
}
