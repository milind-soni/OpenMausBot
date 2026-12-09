import { useState } from "react";
import { Loader2 } from "lucide-react";
import { api, type InstanceInfo } from "@/state/store";
import { useStoreActions } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { useRemoteSignInPlace } from "./SignInPlace";

/** Which Antigravity CLI the accounts run when it is the person's own, with the way to the app's own copy instead. */
export function AntigravityOwnCli({ accounts }: { accounts: readonly InstanceInfo[] }) {
  const { refreshInstances } = useStoreActions();
  const place = useRemoteSignInPlace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const own = accounts.find((instance) => instance.snapshot.ownCli === true);
  if (!own) return null;
  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/instances/${encodeURIComponent(own.instanceId)}/install`, { method: "POST" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      await refreshInstances().catch(() => {});
      setBusy(false);
    }
  };
  const version = own.snapshot.version ?? "";
  return (
    <div data-antigravity-own-cli className="px-2 text-[12px] leading-relaxed text-ink-secondary">
      <p>
        {place === null
          ? t("engineSetup.antigravity.ownCliHere", { version })
          : t("engineSetup.antigravity.ownCliOn", { place, version })}
        {" "}
        <button type="button" disabled={busy} onClick={() => void install()} title={t("engineSetup.antigravity.ownCliInstallHint")}
          className="inline-flex items-center gap-1 font-medium text-accent hover:underline disabled:cursor-wait disabled:opacity-70">
          {busy && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
          {busy ? t("engineSetup.installing") : t("engineSetup.antigravity.ownCliInstall")}
        </button>
      </p>
      {error && <p role="alert" className="mt-1 text-danger">{error}</p>}
    </div>
  );
}
