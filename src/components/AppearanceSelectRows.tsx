import { useState } from "react";
import { t } from "@/lib/i18n";
import { CHAT_TEXT_SIZE_IDS, applyChatTextSize, readChatTextSize, type ChatTextSizeId } from "@/lib/chat-text-size";
import { CHAT_WIDTH_IDS, applyChatWidth, readChatWidth, type ChatWidthId } from "@/lib/chat-width";
import { COMPOSER_ACTION_PLACEMENTS, applyComposerActions, useComposerActions } from "@/lib/composer-actions";
import { FONT_IDS, applyFont, readFont, type FontId } from "@/lib/fonts";
import { setUsageIndicator, useComposerLayout } from "@/lib/composer-layout";
import { USAGE_INDICATORS } from "../../shared/app-settings";
import { parseSidebarToolsLayout, setSidebarToolsLayout, SIDEBAR_TOOLS_LAYOUTS, useSidebarToolsLayout } from "@/lib/sidebar-preferences";
import { SettingRow } from "./SettingsPrimitives";
import { Select } from "./Select";

export function FontRow() {
  const [current, setCurrent] = useState<FontId>(readFont);
  return (
    <SettingRow title={t("settings.font.title")} subtitle={t("settings.font.line")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={current}
        aria-label={t("settings.font.aria")}
        onChange={(event) => {
          // SAFETY: the options are rendered from FONT_IDS, so the value is always a member.
          const id = event.target.value as FontId;
          applyFont(id);
          setCurrent(id);
        }}
      >
        {FONT_IDS.map((id) => (
          <option key={id} value={id}>{t(`settings.font.${id}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}

export function ChatWidthRow() {
  const [current, setCurrent] = useState<ChatWidthId>(readChatWidth);
  return (
    <SettingRow title={t("settings.chatWidth.title")} subtitle={t("settings.chatWidth.line")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={current}
        aria-label={t("settings.chatWidth.aria")}
        onChange={(event) => {
          const id = CHAT_WIDTH_IDS.find((width) => width === event.target.value);
          if (!id) return;
          applyChatWidth(id);
          setCurrent(id);
        }}
      >
        {CHAT_WIDTH_IDS.map((id) => (
          <option key={id} value={id}>{t(`settings.chatWidth.${id}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}

export function ChatTextSizeRow() {
  const [current, setCurrent] = useState<ChatTextSizeId>(readChatTextSize);
  return (
    <SettingRow title={t("settings.chatTextSize.title")} subtitle={t("settings.chatTextSize.line")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={current}
        aria-label={t("settings.chatTextSize.aria")}
        onChange={(event) => {
          const id = CHAT_TEXT_SIZE_IDS.find((size) => size === event.target.value);
          if (!id) return;
          applyChatTextSize(id);
          setCurrent(id);
        }}
      >
        {CHAT_TEXT_SIZE_IDS.map((id) => (
          <option key={id} value={id}>{t(`settings.chatTextSize.${id}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}

/** Where the composer's end buttons sit: beside the field, or on their own row under it. */
export function ComposerActionsRow() {
  const current = useComposerActions();
  return (
    <SettingRow title={t("settings.composerActions.title")} subtitle={t("settings.composerActions.line")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={current}
        aria-label={t("settings.composerActions.aria")}
        onChange={(event) => {
          const id = COMPOSER_ACTION_PLACEMENTS.find((placement) => placement === event.target.value);
          if (id) applyComposerActions(id);
        }}
      >
        {COMPOSER_ACTION_PLACEMENTS.map((id) => (
          <option key={id} value={id}>{t(`settings.composerActions.${id}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}

export function SidebarToolsLayoutRow() {
  const layout = useSidebarToolsLayout();
  return (
    <SettingRow title={t("sidebar.toolsLayout.title")} subtitle={t("sidebar.toolsLayout.subtitle")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={layout}
        aria-label={t("sidebar.toolsLayout.chooseAria")}
        onChange={(event) => setSidebarToolsLayout(parseSidebarToolsLayout(event.target.value))}
      >
        {SIDEBAR_TOOLS_LAYOUTS.map((option) => (
          <option key={option} value={option}>{t(`sidebar.toolsLayout.${option}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}

/** How a plan's usage shows beside the model: today's bars, or one ring for the chat's AI. */
export function UsageIndicatorRow() {
  const { usage } = useComposerLayout();
  return (
    <SettingRow title={t("settings.usageIndicator.title")} subtitle={t("settings.usageIndicator.line")}>
      <Select size="sm" className="w-full max-w-[240px]"
        value={usage}
        aria-label={t("settings.usageIndicator.aria")}
        onChange={(event) => {
          const choice = USAGE_INDICATORS.find((option) => option === event.target.value);
          if (choice) setUsageIndicator(choice);
        }}
      >
        {USAGE_INDICATORS.map((option) => (
          <option key={option} value={option}>{t(`settings.usageIndicator.${option}`)}</option>
        ))}
      </Select>
    </SettingRow>
  );
}
