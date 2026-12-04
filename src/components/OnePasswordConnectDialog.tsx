import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";

import { onePasswordKeyShape, type OnePasswordKeyProblem, type OnePasswordStatus } from "../../shared/logins";
import { t } from "@/lib/i18n";
import { checkOnePasswordKey, connectOnePassword } from "@/lib/logins";
import { ApiError } from "@/state/api";
import { SETTINGS_INPUT } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";
import { ConnectPromises, useKeptOn, ConnectStep, ConnectSteps, HowThisWorks, OpenInBrowser } from "./VaultConnectSteps";

// Security: the key is typed here once and never comes back; the form forgets it once sent or closed.

/** 1Password's own wizard for a new service account, as its developer documentation links it. */
export const ONE_PASSWORD_NEW_KEY_URL = "https://start.1password.com/developer-tools/infrastructure-secrets/serviceaccount/";

const PROBLEMS = {
  "wrong-kind": "settings.vault.connect.problem.wrongKind",
  incomplete: "settings.vault.connect.problem.incomplete",
  refused: "settings.vault.connect.problem.refused",
  "no-vaults": "settings.vault.connect.problem.noVaults",
  "rate-limited": "settings.vault.connect.problem.rateLimited",
  "cant-connect": "settings.vault.connect.problem.cantConnect",
  unavailable: "settings.vault.connect.problem.unavailable",
  unreadable: "settings.vault.connect.problem.unreadable",
} as const satisfies Record<Exclude<OnePasswordKeyProblem, "empty">, string>;

/** What went wrong in the person's language; a server too old to say which keeps its own words. */
export function keyProblemLine(cause: unknown): string {
  const code = cause instanceof ApiError && typeof cause.body?.code === "string" ? cause.body.code : "";
  if (code in PROBLEMS) return t(PROBLEMS[code as keyof typeof PROBLEMS]);
  return cause instanceof Error && cause.message ? cause.message : t("settings.logins.onePassword.error");
}

/** A server from before the check: connecting there still checks the key itself, so the key goes straight to it. */
const cannotCheck = (cause: unknown) => cause instanceof ApiError && (cause.status === 404 || cause.status === 405);

/** Two steps: make a key in 1Password, paste it. The key is checked first, and what it can read is shown before it is kept. */
export function OnePasswordConnectDialog({ team, disabled, onClose, onConnected }: {
  team: boolean;
  disabled: boolean;
  onClose: () => void;
  onConnected: (status: OnePasswordStatus) => Promise<void>;
}) {
  const kept = useKeptOn();
  const [key, setKey] = useState("");
  const [reach, setReach] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typed = (value: string) => { setKey(value); setReach(null); setError(null); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const token = key.trim();
    if (!token || busy) return;
    const shape = onePasswordKeyShape(token);
    if (shape && shape !== "empty") { setError(t(PROBLEMS[shape])); return; }
    setBusy(true);
    setError(null);
    try {
      const vaults = reach ? null : await checkOnePasswordKey(token).catch((cause: unknown) => { if (!cannotCheck(cause)) throw cause; return null; });
      if (vaults) setReach(vaults);
      else { await onConnected(await connectOnePassword(token)); setKey(""); onClose(); }
    }
    catch (cause) { setReach(null); setError(keyProblemLine(cause)); }
    finally { setBusy(false); }
  };
  return (
    <SettingsDialog title={t("settings.logins.onePassword.connect")} onClose={onClose}
      footer={<>
        <button type="button" className="ui-button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" form="onepassword-connect" className="ui-button ui-button-primary gap-1.5" disabled={disabled || busy || !key.trim()}>
          {busy && <Loader2 size={13} className="animate-spin" />}{t(reach ? "settings.logins.onePassword.connect" : "settings.vault.connect.check")}
        </button>
      </>}>
      <form id="onepassword-connect" className="flex flex-col gap-4" onSubmit={(event) => { void submit(event); }}>
        <ConnectPromises lines={[t("settings.vault.connect.onePassword.readOnly"), t("settings.vault.connect.onePassword.reach"), kept("settings.vault.connect.onePassword.keptHere", "settings.vault.connect.onePassword.kept")]} />
        <ConnectSteps>
          <ConnectStep number={1} title={t("settings.vault.connect.onePassword.make")} line={t("settings.vault.connect.onePassword.makeLine")}>
            <OpenInBrowser label={t("settings.vault.connect.onePassword.open")} url={ONE_PASSWORD_NEW_KEY_URL} />
          </ConnectStep>
          <ConnectStep number={2} title={t("settings.vault.connect.onePassword.paste")} line={t("settings.vault.connect.onePassword.pasteHint")}>
            <input name="onePasswordToken" type="password" autoComplete="off" spellCheck={false} maxLength={8192} value={key} aria-label={t("settings.vault.connect.onePassword.paste")}
              onChange={(event) => typed(event.target.value)} disabled={disabled || busy} className={SETTINGS_INPUT} />
            {reach && (
              <p role="status" className="text-[12px] leading-4 text-ink" data-onepassword-reach>
                {t("settings.vault.connect.onePassword.canRead", { vaults: reach.join(", ") })}
                {reach.length > 1 && <span className="mt-0.5 block text-ink-secondary">{t("settings.vault.connect.onePassword.manyVaults")}</span>}
              </p>
            )}
            {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
          </ConnectStep>
        </ConnectSteps>
        <HowThisWorks>
          <p>{t("settings.logins.onePassword.note")}</p>
          {team && <p>{t("settings.logins.onePassword.team")}</p>}
        </HowThisWorks>
      </form>
    </SettingsDialog>
  );
}
