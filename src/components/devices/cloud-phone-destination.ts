import { useEffect, useState } from "react";
import { cloudPhoneDestination, type CloudPhoneDestination } from "@/lib/phone-pairing";
import type { CloudAccountBridge, CloudAccountState } from "../../../electron/cloud-account.mjs";

// Where a phone pairs on this person's Cloud. Not in the account menu: the phone's settings page uses it too, and the
// account menu loads Settings lazily, so that page importing the menu would make the two a loop.
export function useCloudPhoneDestination(enabled: boolean): { cloud: CloudPhoneDestination; bridge?: CloudAccountBridge } {
  const bridge = enabled && !window.ogb?.remoteClient?.active ? window.ogb?.cloudAccount : undefined;
  const [account, setAccount] = useState<CloudAccountState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let active = true, updated = false;
    const unsubscribe = bridge.onState((next) => { updated = true; if (active) setAccount(next); });
    void bridge.state().then((next) => { if (active && !updated) setAccount(next); }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, [bridge]);
  return bridge ? { cloud: cloudPhoneDestination(account), bridge } : { cloud: null };
}
