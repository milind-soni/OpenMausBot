import { ChevronRight, Info } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { SIMPLE_MENU_ROW, MENU_TRAILING } from "../menu-recipe";

export function ChatManagementHelp({ name, children, inMenu = false }: { name: string; children: ReactNode; inMenu?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <div className="w-full min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        {children}
        <button type="button" aria-label={t("botPanel.chatManagement.about")} aria-expanded={expanded} aria-controls={id}
          data-menu-row={inMenu || undefined} onClick={() => setExpanded(!expanded)}
          className="ui-icon-button ui-button-ghost size-7 shrink-0 touch:size-10">
          <Info size={15} aria-hidden="true" />
        </button>
      </div>
      <div id={id} hidden={!expanded} className="max-h-[32dvh] overflow-y-auto px-2 py-1 text-[13px] leading-[18px] text-ink-secondary" tabIndex={expanded ? 0 : undefined}>
        <p>{t("botPanel.chatManagement.scope")}</p>
        <dl className="my-2 space-y-2">
          <div><dt className="font-medium text-ink">{t("botPanel.chatManagement.shared", { name })}</dt>
            <dd>{t("botPanel.chatManagement.sharedHelp", { name })}</dd></div>
          <div><dt className="font-medium text-ink">{t("botPanel.chatManagement.agent", { name })}</dt>
            <dd className="whitespace-pre-line">{t("botPanel.chatManagement.agentHelp", { name })}</dd></div>
        </dl>
        <p>{t("botPanel.chatManagement.changeHelp")}</p>
      </div>
    </div>
  );
}

export function ChatManagementShortcut({ name, mode, onOpen }: { name: string; mode: Bot["acpHarness"]; onOpen: () => void }) {
  return (
    <ChatManagementHelp name={name} inMenu>
      <button type="button" data-menu-row data-chat-management-link onClick={onOpen} className={SIMPLE_MENU_ROW + " flex-1"}>
        <span className="min-w-0 flex-1 text-start">{t("botPanel.chatManagement.shortcut")}</span>
        <span className="max-w-[45%] truncate text-[12px] text-ink-secondary">{t(mode === "agent" ? "botPanel.chatManagement.agent" : "botPanel.chatManagement.shared", { name })}</span>
        <ChevronRight size={14} className={MENU_TRAILING} aria-hidden="true" />
      </button>
    </ChatManagementHelp>
  );
}
