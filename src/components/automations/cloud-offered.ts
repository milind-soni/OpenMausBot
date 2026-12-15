import { useEffect, useState } from "react";

import { brandStatus } from "@/lib/brand";
import { cloudOfferFor } from "@/lib/cloud-offer-popup";
import { promotionsEnabled } from "@/lib/feature-flags";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useDesktopNotices } from "../desktop-notices";
import { localDesktopPage } from "../onboarding/WelcomeGate";
import type { useCloudPlan } from "../ProIntroduction";

/** null while main reads whether an organization runs this desktop. */
function useOrganization(): boolean | null {
  const bridge = window.ogb?.organization;
  const [organization, setOrganization] = useState<boolean | null>(bridge ? null : false);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const read = (next: { status: string; organization?: unknown }) => { if (active) setOrganization(next.status !== "signed-out" && Boolean(next.organization)); };
    const unsubscribe = bridge.onState(read);
    void bridge.state().then(read, () => { if (active) setOrganization(false); });
    return () => { active = false; unsubscribe(); };
  }, [bridge]);
  return organization;
}

/** Whether this page may offer a Cloud by the Cloud popup's own gates (cloudOfferFor: this computer's own page in a
 * packaged, unbranded desktop that sells it, no organization or team, Promotional messages on, no Cloud plan yet); false
 * while any of them is unknown. `plan`: the caller's useCloudPlan(). */
export function useCloudOffered(plan: ReturnType<typeof useCloudPlan>): boolean {
  const { config, configLoaded } = useStoreSelector((s) => ({ config: s.config, configLoaded: s.config !== null }), sameFields);
  const remote = window.ogb?.remoteClient?.active === true;
  const here = localDesktopPage() && !remote && Boolean(window.ogb?.cloudAccount) && config?.cloudHome !== true;
  const desktop = here ? window.ogb?.desktopNotices : undefined;
  const desktopState = useDesktopNotices(desktop);
  const organization = useOrganization();
  return here && configLoaded && cloudOfferFor({
    here, sold: !desktop ? false : desktopState ? desktopState.cloud : null, branded: brandStatus().source === "file", organization,
    team: Boolean(config?.team), promotions: promotionsEnabled(config), account: plan?.account ?? null,
  }) === true;
}
