import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AlertTriangle, Loader2, Shield } from "lucide-react";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { macCuaPermissionMessage, missingMacCuaPermissions } from "@/lib/mac-cua-permissions";
import { MacCuaRecoveryActions } from "./MacCuaRecoveryActions";
import { NotNowButton } from "./NoticeCard";
import { SettingsLook } from "./SettingsPrimitives";
import { t } from "@/lib/i18n";

let hiddenUntilRelaunch = false;
const hiddenListeners = new Set<() => void>();
const subscribeHidden = (listener: () => void) => { hiddenListeners.add(listener); return () => { hiddenListeners.delete(listener); }; };
const readHidden = () => hiddenUntilRelaunch;

export function hideMacLocalControlUntilRelaunch() {
  hiddenUntilRelaunch = true;
  for (const listener of hiddenListeners) listener();
}

export async function openMacControlSettings(
  open: (pane: "accessibility" | "screen") => Promise<void> | undefined = (pane) => window.ogb?.permOpenSettings?.(pane),
) {
  await open("accessibility");
  if (hiddenUntilRelaunch) return;
  await open("screen");
}

export function MacLocalControl() {
  const { capabilities } = useDesktopCapabilities();
  const hidden = useSyncExternalStore(subscribeHidden, readHidden, readHidden);
  const promptsDisabled = capabilities.localComputer.reasonCode === "permission-prompts-disabled";
  const reason = capabilities.localComputer.available ? null : capabilities.localComputer.message;
  const permissionMessage = macCuaPermissionMessage(missingMacCuaPermissions(reason));
  const [pending, setPending] = useState(false);
  const [awaitingGrant, setAwaitingGrant] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);

  const setPromptsDisabled = async (disabled: boolean) => {
    if (!window.ogb?.localControl?.setPermissionPromptsDisabled) {
      if (disabled) hideMacLocalControlUntilRelaunch();
      return;
    }
    setPending(true);
    setError(null);
    try {
      await window.ogb.localControl.setPermissionPromptsDisabled(disabled);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  const retry = async () => {
    setPending(true);
    setError(null);
    try {
      await window.ogb?.localControl?.retry();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  const openSettings = async () => {
    setError(null);
    setAwaitingGrant(true);
    try {
      await openMacControlSettings();
    } catch (reason) {
      setAwaitingGrant(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  useEffect(() => {
    if (!awaitingGrant || hidden) return;
    let used = false;
    const onFocus = () => {
      if (used) return;
      if (document.visibilityState !== "visible") return;
      used = true;
      setAwaitingGrant(false);
      void retry();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [awaitingGrant, hidden]);

  if (capabilities.host.platform !== "darwin" || capabilities.localComputer.reasonCode === "remote-server") return null;
  if (capabilities.localComputer.available || capabilities.localComputer.reasonCode === "macos-version-unsupported") return null;

  if (promptsDisabled) {
    if (!settings) return null;
    return (
      <section data-mac-control-disabled="" className="flex items-start gap-3">
        <Shield size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="text-[14px] leading-5 text-ink">{t("computer.mac.promptsDisabledTitle")}</div>
          <p className="text-[12px] leading-4 text-ink-secondary">{t("computer.mac.promptsDisabledDetail")}</p>
          {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <button type="button" data-mac-enable-prompts="" onClick={() => void setPromptsDisabled(false)} disabled={pending} className="settings-quiet cursor-pointer">
              {t("computer.mac.promptsEnable")}
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (hidden) return null;

  if (settings) {
    // In Settings: an ordinary row. A 16 px warning mark, the title, its reason, and one primary; Retry and Not now quiet.
    return (
      <section data-mac-control="" className="flex items-start gap-3">
        <AlertTriangle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="text-[14px] leading-5 text-ink">{t("computer.mac.allowTitle")}</div>
          <p className="text-[12px] leading-4 text-ink-secondary">{permissionMessage ?? t("computer.mac.permission.generic")}</p>
          {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {permissionMessage && reason && <MacCuaRecoveryActions reason={reason} />}
            {!permissionMessage && (
              <button type="button" onClick={() => void openSettings()} disabled={pending} className="ui-button ui-button-md ui-button-primary rounded-full">
                {t("computer.mac.openSystemSettings")}
              </button>
            )}
            <button type="button" onClick={() => void retry()} disabled={pending} className="settings-quiet cursor-pointer">{t("commandAllowlist.retry")}</button>
            {!pending && <button type="button" onClick={hideMacLocalControlUntilRelaunch} className="settings-quiet cursor-pointer">{t("phone.intro.notNow")}</button>}
            {!pending && <button type="button" data-mac-dont-ask="" onClick={() => void setPromptsDisabled(true)} className="settings-quiet cursor-pointer">{t("computer.mac.dontAskAgain")}</button>}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="mt-4 rounded-xl border border-warning/25 bg-warning/10 p-4">
      <div className="flex items-start gap-3">
        <Shield size={16} className="mt-0.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium text-ink">{t("computer.mac.allowTitle")}</div>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">
            {permissionMessage ?? t("computer.mac.permission.generic")}
          </p>
          {reason && <details className="mt-2 text-[12px] text-ink-secondary"><summary className="cursor-pointer">{t("computer.mac.permission.driverDetail")}</summary><p className="mt-1 break-words">{reason}</p></details>}
          {error && (
            <div className="mt-2 flex gap-1.5 text-[12px] text-danger">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {permissionMessage && reason && <MacCuaRecoveryActions reason={reason} />}
            {!permissionMessage && (
              <button
                type="button"
                onClick={() => void openSettings()}
                disabled={pending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
              >
                {t("computer.mac.openSystemSettings")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void retry()}
              disabled={pending}
              className="inline-flex items-center gap-1.5 rounded-lg border border-hairline/50 px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-raised disabled:opacity-50"
            >
              {pending && <Loader2 size={13} className="animate-spin" />}
              {t("commandAllowlist.retry")}
            </button>
            {!pending && <NotNowButton onClick={hideMacLocalControlUntilRelaunch} />}
            {!pending && (
              <button
                type="button"
                data-mac-dont-ask=""
                onClick={() => void setPromptsDisabled(true)}
                className="inline-flex items-center rounded-lg px-3 py-1.5 text-[13px] font-medium text-ink-secondary hover:bg-raised hover:text-ink"
              >
                {t("computer.mac.dontAskAgain")}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
