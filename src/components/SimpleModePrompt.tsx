import { useState } from "react";
import { Sparkles } from "lucide-react";
import { track } from "@/lib/analytics";
import { t } from "@/lib/i18n";
import { readAdvancedMode, setAdvancedMode, useAdvancedMode } from "@/lib/interface-mode";
import { markSimpleModePromptSeen } from "@/lib/simple-mode-prompt";
import { NoticeCard } from "./NoticeCard";
import { Switch } from "./SettingsPrimitives";

export const SIMPLE_MODE_PROMPT = "[data-simple-mode-prompt]";
const TITLE = "simple-mode-prompt-title";

export function reportSimpleModePrompt(action: "shown" | "toggled" | "closed", advanced = readAdvancedMode()): void {
  track("simple_mode_prompt", { action, mode: advanced ? "advanced" : "simple" });
}

/** Once per browser (AppNotices): a note in the window's corner with a switch for Simple mode, which changes the app
 * beside it as it is flipped. It takes no focus and covers no work; × and Escape (from inside it) close it for good.
 * The mode stays in Settings → General. */
export function SimpleModePrompt({ onClose }: { onClose: () => void }) {
  const advanced = useAdvancedMode();
  const simple = !advanced;
  // Its words stay those it opened with; the switch follows the mode, here or from another tab.
  const [openedSimple] = useState(simple);
  const close = () => {
    reportSimpleModePrompt("closed", advanced);
    markSimpleModePromptSeen();
    onClose();
  };
  const flip = () => {
    setAdvancedMode(simple);
    reportSimpleModePrompt("toggled", simple);
  };
  return (
    <NoticeCard titleId={TITLE} notice="simple-mode" icon={Sparkles} onDismiss={close} dismissLabel={t("common.close")}
      title={t(openedSimple ? "simpleModePrompt.titleOn" : "simpleModePrompt.title")}>
      <div data-simple-mode-prompt="">
        <p id="simple-mode-prompt-body" className="mt-1.5 text-[13px] leading-[18px] text-ink-secondary">{t("simpleModePrompt.body")}</p>
        <div className="mt-3 flex min-h-9 items-center gap-3">
          <span className="min-w-0 flex-1">
            <span aria-hidden="true" className="block text-[13px] font-medium leading-[18px]">{t("simpleModePrompt.switch")}</span>
            <span id="simple-mode-switch-hint" className="block text-[12px] leading-4 text-ink-secondary">{t("simpleModePrompt.switchHint")}</span>
          </span>
          <Switch checked={simple} onClick={flip} aria-label={t("simpleModePrompt.switch")} aria-describedby="simple-mode-switch-hint" data-simple-mode-switch="" />
        </div>
        <p className="mt-2 text-[12px] leading-4 text-ink-tertiary">{t("simpleModePrompt.where")}</p>
      </div>
    </NoticeCard>
  );
}
