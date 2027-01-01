import { useEffect, useMemo, useState } from "react";
import { appVersion } from "@/lib/app-links";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { savedStepsHere, skillsLibraryEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
export { useSettingsPlace, type SettingsPlace } from "./settings-place";
import { useAdvancedMode } from "@/lib/interface-mode";
import { featureKnown } from "@/lib/use-feature";
import { railShown, usePlaces, type RailPlace } from "@/lib/places";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useLocalVoiceAvailable } from "@/lib/speech-models";
import { teamShell } from "@/lib/team-layout";
import { useStorageReport } from "@/lib/use-storage-report";
import { useStoreSelector } from "@/state/store-select";
import { workspacesAvailable } from "../WorkspacesSection";
import type { SettingsContext } from "./settings-index";

export function useSettingsContext(): SettingsContext {
  const config = useStoreSelector((state) => state.config);
  const advanced = useAdvancedMode();
  const admin = useOwnerOrAdmin() === true;
  const places = usePlaces();
  const known = useKnownPlaceCount();
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  const client = ogb?.remoteClient?.active === true;
  const cloud = config?.cloudHome === true;
  const team = Boolean(config?.team);
  const desktop = Boolean(ogb);
  const here = pageIsThisComputer();
  const home = here || Boolean(ogb?.home);
  const placesShown = known > 1 || (!ogb?.environments && railShown(places));
  const plan = desktop ? Boolean(ogb?.cloudAccount || (ogb?.cloudPlan && cloud)) : cloud && !team && admin;
  const organization = Boolean(ogb?.organization) && !client;
  const environments = Boolean(ogb?.environments);
  const installations = workspacesAvailable(config);
  const customers = config?.customers === true;
  const skills = skillsLibraryEnabled(config), savedSteps = savedStepsHere(config), suggestions = config?.features?.suggestions !== undefined, appWatch = config?.features?.appWatch !== undefined, automationCanvas = featureKnown(config, "automationCanvas");
  const storage = useStorageReport({ enabled: admin && !client }).status === "ready";
  const ownSignIn = useStoreSelector((state) => state.instances.some((instance) => instance.readOnly && instance.ownSignIn));
  const voice = useLocalVoiceAvailable();
  const teamLayout = teamShell(config, advanced);
  return useMemo(() => ({ desktop, here, home, cloud, team, client, admin, places: placesShown, plan, organization, environments, installations, customers, skills, advanced, storage, savedSteps, automationCanvas, ownSignIn, voice, teamLayout, suggestions, appWatch }),
    [desktop, here, home, cloud, team, client, admin, placesShown, plan, organization, environments, installations, customers, skills, advanced, storage, savedSteps, automationCanvas, ownSignIn, voice, teamLayout, suggestions, appWatch]);
}

/** How many places this app knows (a hidden rail's included), from main's environments list. */
function useKnownPlaceCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const environments = window.ogb?.remoteClient?.active ? undefined : window.ogb?.environments;
    if (!environments) return;
    let alive = true;
    void environments.state().then((next) => { if (alive) setCount(next?.environments?.length ?? 0); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return count;
}

export interface OtherPlace {
  key: string;
  name: string;
  kind: RailPlace["kind"];
  color: string | null;
  open: () => void;
}

/** The person's other places, in rail order: from the rail where this page has it, else from this computer's list of
 * environments (the window's own rail keeps its list to itself). */
export function useOtherPlaces(page?: string): OtherPlace[] {
  const { places } = usePlaces();
  const [listed, setListed] = useState<OtherPlace[]>([]);
  const environments = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.environments;
  useEffect(() => {
    if (!environments || places.length > 0) return;
    let alive = true;
    void environments.state().then((state) => {
      if (!alive || !state) return;
      setListed(state.environments.filter((entry) => entry.id !== state.activeId).map((entry) => ({
        key: entry.id,
        name: entry.kind === "local" && !entry.dataDir ? t("rail.thisComputer") : entry.name,
        kind: entry.kind !== "remote" ? "computer" as const : entry.home || entry.cloud ? "cloud" as const : "server" as const,
        color: entry.color ?? null,
        open: () => void environments.switch(entry.id),
      })));
    }).catch(() => {});
    return () => { alive = false; };
  }, [environments, places.length]);
  const open = typeof window === "undefined" ? undefined : window.ogb?.workspaces?.open;
  if (places.length > 0) {
    return places.filter((place) => !place.active).map((place) => ({
      key: place.id, name: place.name, kind: place.kind, color: place.color ?? null, open: () => void open?.(place.id),
    }));
  }
  // A Cloud's page in the desktop window can't read the rail's list, but This computer is always on it.
  const openComputer = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.rail?.openComputer;
  if (listed.length === 0 && openComputer && !pageIsThisComputer()) {
    return [{ key: "computer", name: t("rail.thisComputer"), kind: "computer", color: null, open: () => void openComputer(page).catch(() => {}) }];
  }
  return listed;
}

export const versionLine = (version = appVersion()): string => t("settings.overview.version", { version });
