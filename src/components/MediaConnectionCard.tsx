import { useState } from "react";

import { t } from "@/lib/i18n";
import type { MediaConnection } from "../../shared/media-connections";
import { MODELGO_URL } from "../../shared/modelgo";
import type { KeyId } from "./keys/key-catalog";
import { KEYS_ANCHOR_FOR_FOCUS, requestKeyFocus } from "./keys/key-focus";
import { useSettingsShell } from "./settings/settings-shell";
import { SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";

export const CONNECTION_NAME: Record<MediaConnection, string> = { openai: "OpenAI", gemini: "Gemini", openrouter: "OpenRouter", xai: "Grok (xAI)", modelgo: "ModelGo" };
/** The API keys row each connection's key is saved in, and the AI page anchor that shows it: the AI providers' rows are
 * listed only at "ai-keys"; a row further down is reached without the jump to that block's top. */
const KEY_ROW: Record<MediaConnection, { row: KeyId; anchor: string }> = {
  openai: { row: "openai", anchor: "ai-keys" }, gemini: { row: "geminiTts", anchor: KEYS_ANCHOR_FOR_FOCUS },
  openrouter: { row: "openrouter", anchor: "ai-keys" }, xai: { row: "xai", anchor: "ai-keys" }, modelgo: { row: "modelgo", anchor: "ai-keys" },
};
const KEY_URL: Record<MediaConnection, string> = {
  openai: "https://platform.openai.com/api-keys", gemini: "https://aistudio.google.com/apikey", openrouter: "https://openrouter.ai/keys", xai: "https://console.x.ai", modelgo: MODELGO_URL,
};

export type MediaTestVerdict = { ok: boolean; text: string };

/** Says which connection a media provider uses, instead of asking for its key again: connect it once under API keys.
 * `separateKey` is a key saved for this feature alone, which is used until it is removed. `scope` names what a Test
 * verdict was about, so the verdict goes away once that changes. */
export function MediaConnectionCard({ connection, block, connected, separateKey, test, scope = "" }: {
  connection: MediaConnection;
  block: string;
  connected: boolean;
  separateKey?: { remove: () => Promise<void> };
  test: () => Promise<MediaTestVerdict>;
  scope?: string;
}) {
  const { go } = useSettingsShell();
  const [busy, setBusy] = useState<"test" | "remove" | null>(null);
  const [tested, setTested] = useState<(MediaTestVerdict & { scope: string }) | null>(null);
  const verdict = tested?.scope === scope ? tested : null;
  const provider = CONNECTION_NAME[connection];
  const usable = connected || Boolean(separateKey);
  const openKey = () => { requestKeyFocus(KEY_ROW[connection].row); go("ai", KEY_ROW[connection].anchor); };

  const run = async (kind: "test" | "remove", work: () => Promise<MediaTestVerdict | void>) => {
    setBusy(kind);
    setTested(null);
    try {
      const result = await work();
      if (result) setTested({ ...result, scope });
    } catch (cause) {
      setTested({ ok: false, text: cause instanceof Error ? cause.message : String(cause), scope });
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsGroup label={provider} block={block}>
      <SettingsRows>
        <div className="flex flex-col gap-2 px-4 pb-4 pt-3 text-[13px] leading-[18px] text-ink-secondary" data-media-connection={connection}>
          <span role="status" className="flex items-center">
            {usable ? <StatusDot tone="success" /> : <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />}
            {t(separateKey ? "media.connection.separate" : connected ? "media.connection.uses" : "media.connection.none", { provider })}
          </span>
          {verdict && <span role={verdict.ok ? "status" : "alert"} className={verdict.ok ? undefined : "text-danger"}>{verdict.text}</span>}
          <p>
            {t("media.connection.help", { provider })}{" "}
            {!usable && <a href={KEY_URL[connection]} target="_blank" rel="noreferrer" className="text-accent-text hover:underline focus-visible:underline">{t("imageGen.key.get")}</a>}
          </p>
          <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
            {separateKey && <button type="button" onClick={() => void run("remove", separateKey.remove)} disabled={busy !== null} data-danger="" className="settings-quiet mr-auto -ms-1.5 cursor-pointer">{t("media.connection.removeSeparate")}</button>}
            {usable && <button type="button" onClick={() => void run("test", test)} disabled={busy !== null} className="ui-button ui-button-md cursor-pointer rounded-full">{busy === "test" ? t("keys.testing") : t("keys.test")}</button>}
            <button type="button" onClick={openKey} className="ui-button ui-button-md cursor-pointer rounded-full">
              {connected ? t("media.connection.change") : t("media.connection.connect", { provider })}
            </button>
          </div>
        </div>
      </SettingsRows>
    </SettingsGroup>
  );
}
