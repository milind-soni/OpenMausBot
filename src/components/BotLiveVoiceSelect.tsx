import type { ReactNode } from "react";
import { botCallVoice, GEMINI_LIVE_VOICE_OPTIONS, LIVE_VOICE_OPTIONS } from "../../shared/live-call";
import { t } from "@/lib/i18n";
import { liveVoiceShortName } from "@/lib/voice-defaults";
import type { Bot } from "@/state/store";
import { Select } from "./Select";

/** The bot's own Live call voice. Empty follows the app's default call voice, named by `defaultVoice` when known; a saved
 * voice of the other provider's kind shows as the default. */
export function BotLiveVoiceSelect({ bot, gemini, defaultVoice, tag, onChange }: {
  bot: Pick<Bot, "name" | "liveVoice">;
  gemini: boolean;
  defaultVoice?: string;
  tag?: ReactNode;
  onChange: (liveVoice: string) => void;
}) {
  const options = gemini ? GEMINI_LIVE_VOICE_OPTIONS : LIVE_VOICE_OPTIONS;
  const defaultName = defaultVoice ? liveVoiceShortName(options.find((option) => option.id === defaultVoice)?.label ?? defaultVoice) : undefined;
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="flex items-center gap-1.5 text-ink-secondary">{t("call.live.botVoice", { name: bot.name })}{tag}</span>
      <Select size="sm" value={botCallVoice(bot.liveVoice, "", gemini)} onChange={(event) => onChange(event.target.value)}>
        <option value="">{defaultName ? t("voice.useDefault", { name: defaultName }) : t("call.live.botVoiceDefault")}</option>
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </Select>
    </label>
  );
}
