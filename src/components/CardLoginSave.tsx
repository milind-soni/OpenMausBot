import { useEffect, useState } from "react";

import type { Surface } from "../../shared/wire";
import { browserMatesOf } from "../../shared/browser-mates";
import { t } from "@/lib/i18n";
import { cardSaveTarget, saveLoginFromCard } from "@/lib/logins";
import { useStoreSelector } from "@/state/store-select";
import { returnFocusToComposer } from "./AskCard";
import { LoginForm } from "./LoginForm";

// Security: a saved login is encrypted on the server and filled by fill_login; neither the bot nor any screen ever gets
// it back.

const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** fill_login reaches only the built-in browser (and My Chrome); a desktop paired to another host relays no passwords. */
export const canSaveCardLogin = (place: Surface) => place === "browser" && window.ogb?.remoteClient?.active !== true;

/** The masked username and password form a sign-in card opens to save a login for its site, then settle the card. */
export function CardLoginSave({ botId, botName, threadId, messageId, url, site, onClose, onSaved }: {
  botId: string;
  botName: string;
  threadId: string;
  messageId: string;
  /** The page the card names, for the site shown until the host says which one the login is saved for. */
  url: string;
  site: string;
  /** Cancel, or the login was saved. */
  onClose: () => void;
  onSaved?: () => void;
}) {
  // A login saved here is kept to every bot this browser signs in (server/bot-logins.ts cardBots).
  const mates = useStoreSelector((state) => browserMatesOf(state.bots, botId).flatMap((id) => state.bots.find((bot) => bot.id === id)?.name ?? []), sameStrings);
  const [target, setTarget] = useState<{ site: string; signInHost?: string } | null>(null);
  const [alsoThere, setAlsoThere] = useState(false);

  // A sign-in page on another site is added only when the person ticks it, seeing its host named.
  useEffect(() => {
    let current = true;
    cardSaveTarget({ botId, threadId, messageId }).then((found) => { if (current) setTarget(found); }, () => undefined);
    return () => { current = false; };
  }, [botId, threadId, messageId]);

  let pageHost = site;
  try { pageHost = new URL(url).hostname; } catch {}
  return (
    <div className="mt-2.5" data-testid="sign-in-save">
      <p className="mb-2 text-[13px] leading-snug text-ink-secondary">{mates.length
        ? t("signIn.save.noteShared", { name: botName, site: target?.site ?? pageHost, bots: mates.join(", ") })
        : t("signIn.save.note", { name: botName, site: target?.site ?? pageHost })}</p>
      <LoginForm submitLabel={t("signIn.save.submit")} autoFocus onCancel={onClose}
        onSubmit={async (fields) => {
          await saveLoginFromCard({ botId, threadId, messageId }, fields, alsoThere ? target?.signInHost : undefined);
          onClose();
          onSaved?.();
          returnFocusToComposer();
        }}>
        {target?.signInHost && (
          <label className="flex items-start gap-2 text-[13px] leading-snug text-ink" data-testid="sign-in-save-elsewhere">
            <input type="checkbox" name="signInHost" className="mt-[2px]" checked={alsoThere} onChange={(event) => setAlsoThere(event.target.checked)} />
            <span dir="auto">{t("signIn.save.elsewhere", { host: target.signInHost })}</span>
          </label>
        )}
      </LoginForm>
    </div>
  );
}
