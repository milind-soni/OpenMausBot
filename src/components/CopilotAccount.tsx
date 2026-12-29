import { useState } from "react";
import { t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { DeviceSignIn } from "./DeviceSignIn";

/** GitHub Copilot signs in to another account while it is still on one, which is also the only way off the GitHub CLI's
 * login: Copilot cannot sign that one out. */
export function SwitchCopilotAccount({ instance }: { instance: InstanceInfo }) {
  const [switching, setSwitching] = useState(false);
  const { authentication, snapshot } = instance;
  if (instance.driverKind !== "copilotAgent" || authentication?.method !== "device-code" || !snapshot.account) return null;
  return (
    <div data-switch-account={instance.instanceId} className="mt-3">
      {switching ? <>
        <p className="text-[12px] leading-relaxed text-ink-secondary">{t("engineSetup.copilot.switchHint")}</p>
        <DeviceSignIn instanceId={instance.instanceId} provider="copilot" autoStart onDone={() => setSwitching(false)} />
      </> : <>
        {authentication.signOut !== true && <p className="mb-2 text-[12px] leading-relaxed text-ink-secondary">{t("engineSetup.copilot.githubCliLogin")}</p>}
        <button type="button" className="ui-button" onClick={() => setSwitching(true)}>{t("engineSetup.copilot.switchAccount")}</button>
      </>}
    </div>
  );
}

/** GitHub Copilot running on the person's own models alone. */
export function CopilotOwnModels({ instance }: { instance: InstanceInfo }) {
  const signedIn = instance.snapshot.account !== undefined;
  return (
    <div data-own-models-only={instance.instanceId}>
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t(signedIn ? "engineSetup.copilot.ownModelsNoPlan" : "engineSetup.copilot.ownModels")}</p>
      {!signedIn && <DeviceSignIn instanceId={instance.instanceId} provider="copilot" />}
    </div>
  );
}
