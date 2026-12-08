import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bug } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { asksDevsEmail, mayAskDevsEmail } from "@/lib/devs-contact";
import { t } from "@/lib/i18n";
import type { SessionState } from "@/lib/session";
import { readSharedSessionState } from "@/lib/shared-session";
import { api, ApiError, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { contactAddress } from "../../shared/contact-address";
import { tagsDevs } from "../../shared/devs-mention";
import { SETTINGS_INPUT } from "./SettingsPrimitives";

export function DevsEmailDialog({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const id = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = contactAddress(email);
  const close = () => { if (!saving) onClose(); };
  useModalDialog(dialog, close);
  useEffect(() => { input.current?.focus(); }, []);

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ profile: { email: valid } }), timeoutMs: 10_000 });
      if (config.profile) dispatch({ type: "profileSaved", profile: { email: config.profile.email } });
      onSaved();
    } catch (failure) {
      setSaving(false);
      setError(failure instanceof ApiError && failure.message ? failure.message : t("devs.email.failed"));
      input.current?.focus();
    }
  };

  return createPortal(
    <div className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`} aria-busy={saving || undefined} tabIndex={-1}
        data-devs-email-dialog="" className="ui-modal animate-pop-in w-full max-w-[400px] p-5 text-ink outline-none motion-reduce:animate-none">
        <h2 id={`${id}-title`} className="flex items-center gap-2 text-[20px] font-semibold tracking-[-0.01em]"><Bug aria-hidden="true" size={16} />{t("devs.email.title")}</h2>
        <p id={`${id}-body`} className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{t("devs.email.body")}</p>
        <form className="mt-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <input ref={input} type="email" autoComplete="email" spellCheck={false} value={email} disabled={saving} aria-label={t("phone.signIn.email")}
            aria-invalid={error ? true : undefined} placeholder={t("common.emailPlaceholder")} className={SETTINGS_INPUT}
            onChange={(event) => { setEmail(event.target.value); setError(null); }} />
          {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={close} className="ui-button ui-button-md">{t("common.cancel")}</button>
            <button type="submit" disabled={saving || !valid} className="ui-button ui-button-md ui-button-primary">{t(saving ? "devs.email.sending" : "devs.email.send")}</button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

export function useDevsEmailAsk() {
  const facts = useStoreSelector((state) => ({ profileEmail: state.config?.profile?.email, team: Boolean(state.config?.team),
    usageData: state.config?.privacy?.usageData !== false }), sameFields);
  const [held, setHeld] = useState<{ send: () => void } | null>(null);
  const alive = useRef(true), reading = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // The session is read only once a message tags @devs and the store has no address: reading it as the composer mounts
  // would draw the composer again on every chat switch. While it is read the message waits, then goes or asks; another
  // Enter meanwhile is the same message, so it starts nothing.
  const asks = (text: string, botNames: readonly string[], send: () => void): boolean => {
    if (!tagsDevs(text, botNames) || !mayAskDevsEmail(facts)) return false;
    if (reading.current) return true;
    reading.current = true;
    void readSharedSessionState().catch((): SessionState | null => null).then((session) => {
      reading.current = false;
      if (!alive.current) return;
      if (asksDevsEmail({ session, ...facts })) setHeld({ send });
      else send();
    });
    return true;
  };
  const dialog = held ? <DevsEmailDialog onClose={() => setHeld(null)} onSaved={() => { setHeld(null); held.send(); }} /> : null;
  return { asks, dialog };
}
