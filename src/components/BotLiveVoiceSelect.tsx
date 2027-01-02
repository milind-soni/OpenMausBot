import { botCallVoice, CODEX_LIVE_VOICE_OPTIONS, GEMINI_LIVE_VOICE_OPTIONS, LIVE_VOICE_OPTIONS } from "../../shared/live-call";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { Select } from "./Select";

/** The bot's own Live call voice. Empty follows the app's default call voice; a saved voice of the other provider's kind shows as the default. */
export function BotLiveVoiceSelect({ bot, gemini, codex, onChange }: {
  bot: Pick<Bot, "name" | "liveVoice">;
  gemini: boolean;
  codex?: boolean;
  onChange: (liveVoice: string) => void;
}) {
  const kind = codex ? "codex" : gemini;
  const options = kind === "codex" ? CODEX_LIVE_VOICE_OPTIONS : kind ? GEMINI_LIVE_VOICE_OPTIONS : LIVE_VOICE_OPTIONS;
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-ink-secondary">{t("call.live.botVoice", { name: bot.name })}</span>
      <Select size="sm" value={botCallVoice(bot.liveVoice, "", kind)} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t("call.live.botVoiceDefault")}</option>
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </Select>
    </label>
  );
}
