import { t } from "@/lib/i18n";
import { clock } from "./cloud-buy/SignInScreen";
import type { PhoneSetupController } from "./PhoneSetupFlow";

export const RESEND_CODE_AFTER_MS = 60_000;

const ACTION = "text-[12px] tabular-nums text-ink-secondary hover:text-ink disabled:opacity-40";

export function PhoneSetupCodeActions({ c, failed }: { c: PhoneSetupController; failed: boolean }) {
  const wait = c.resendAt - Date.now();
  return (
    <>
      <button disabled={c.accountBusy || wait > 0} onClick={c.requestCode} className={ACTION}>
        {wait > 0 ? t("cloudBuy.signIn.resendIn", { time: clock(wait) }) : t("cloudBuy.signIn.resend")}
      </button>
      <button disabled={c.accountBusy} onClick={c.changeEmail} className={ACTION}>
        {t("phone.signIn.otherEmail")}
      </button>
      {!failed && (
        <p className="text-[12px] text-ink-secondary">{t("phone.signIn.expires")} {t("phone.signIn.newestCode")}</p>
      )}
    </>
  );
}
