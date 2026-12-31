import { t } from "@/lib/i18n";
import { clock } from "./cloud-buy/SignInScreen";
import type { PhoneSetupController } from "./PhoneSetupFlow";

export const RESEND_CODE_AFTER_MS = 60_000;

const ACTION = "text-[12px] tabular-nums text-ink-secondary hover:text-ink disabled:opacity-40";

export function PhoneSetupHaveCode({ c, disabled }: { c: PhoneSetupController; disabled: boolean }) {
  return (
    <button disabled={c.accountBusy || disabled} onClick={c.haveCode} className={`mt-3 ${ACTION}`}>
      {t("phone.signIn.haveCode")}
    </button>
  );
}

export function PhoneSetupCodeField({ c }: { c: PhoneSetupController }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12px] font-medium text-ink-secondary">{t("phone.signIn.emailCode")}</span>
      <input
        autoFocus
        autoComplete="one-time-code"
        inputMode="numeric"
        value={c.code}
        disabled={c.accountBusy}
        onChange={(event) => c.setCode(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && c.code.length === 8 && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) c.verifyCode();
        }}
        placeholder="12345678"
        className="rounded-lg border border-hairline/50 bg-inset px-3 py-2.5 font-mono text-[16px] tracking-[0.18em] text-ink outline-none placeholder:tracking-normal placeholder:text-ink-tertiary focus:border-accent disabled:opacity-50"
      />
    </label>
  );
}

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
