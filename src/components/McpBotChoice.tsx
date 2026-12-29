import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { reasonKey, type McpAccessChoice, type McpAccessRow } from "@/lib/mcp-server-access";
import type { McpAccessMode } from "../../shared/mcp-bot-access";

const MODES: readonly McpAccessMode[] = ["all", "selected", "none"];

export interface McpChoiceBot extends Pick<McpAccessRow, "id" | "name"> {
  hidden?: boolean;
  busy?: boolean;
  editable?: boolean;
  /** It keeps to a list of servers of its own, which no new server joins by itself. */
  fixedList?: boolean;
  /** Shown beside the name: what this bot can do with the server now. */
  status?: McpAccessRow["status"];
  reason?: McpAccessRow["reason"];
}

/** All bots, Selected bots or No bots, and with Selected a searchable list of bots to tick. Shared by the row's sheet
 * and the Add server sheet; it only edits the choice, whoever owns saving it. */
export function McpBotChoice({ bots, choice, onChange, disabled = false, name, currentNote }: {
  bots: readonly McpChoiceBot[];
  /** With `current`: who has it while none of the three is chosen. */
  currentNote: string;
  choice: McpAccessChoice;
  onChange: (choice: McpAccessChoice) => void;
  disabled?: boolean;
  /** Names the radio group for assistive tech. */
  name: string;
}) {
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const hiddenCount = bots.filter((bot) => bot.hidden).length;
  const needle = query.trim().toLowerCase();
  const shown = bots.filter((bot) => (showHidden || !bot.hidden || choice.selected.has(bot.id)) && (!needle || bot.name.toLowerCase().includes(needle)));
  const toggle = (id: string) => {
    const next = new Set(choice.selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    onChange({ ...choice, selected: next });
  };
  return (
    <div data-mcp-bot-choice>
      <div role="radiogroup" aria-label={t("mcpAccess.title")} className="grid gap-2 sm:grid-cols-3">
        {MODES.map((mode) => (
          <label key={mode} className={cn("cursor-pointer rounded-lg border px-3 py-2 text-[12px]", choice.mode === mode ? "border-accent bg-accent/5" : "border-hairline/60 hover:bg-raised", disabled && "cursor-not-allowed opacity-50")}>
            <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <input type="radio" name={name} value={mode} checked={choice.mode === mode} disabled={disabled} onChange={() => onChange({ ...choice, mode })} />
              {t(`mcpAccess.mode.${mode}`)}
            </span>
            <span className="mt-1 block text-ink-secondary">{t(`mcpAccess.mode.${mode}Hint`)}</span>
          </label>
        ))}
      </div>
      {choice.mode === "current" && <p data-mcp-current role="note" className="mt-2 text-[12px] text-ink-secondary">{currentNote}</p>}
      {choice.mode === "selected" && (
        <div className="mt-3">
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("mcpAccess.search")} aria-label={t("mcpAccess.search")}
            className="w-full rounded-lg border border-hairline/60 bg-raised px-3 py-2 text-[13px] text-ink outline-none focus:border-accent touch:min-h-10" />
          <ul className="mt-2 max-h-56 divide-y divide-hairline/40 overflow-auto rounded-lg border border-hairline/40">
            {shown.length === 0 && <li className="px-3 py-2 text-[12px] text-ink-secondary">{t("mcpAccess.noMatch")}</li>}
            {shown.map((bot) => {
              const locked = bot.editable === false;
              return (
                <li key={bot.id} data-mcp-bot-row={bot.id}>
                  <label className={cn("flex items-start gap-2 px-3 py-2 touch:py-2.5", locked ? "cursor-not-allowed opacity-60" : "cursor-pointer")}>
                    <input type="checkbox" className="mt-1" checked={choice.selected.has(bot.id)} disabled={disabled || locked} onChange={() => toggle(bot.id)} />
                    <span className="min-w-0 flex-1 leading-5">
                      <span className="text-[13px] text-ink">{bot.name}{bot.hidden ? <span className="ml-1.5 text-[11px] text-ink-secondary">{t("mcpAccess.hiddenBot")}</span> : null}</span>
                      {bot.status && choice.selected.has(bot.id) && <span className="block text-[12px] text-ink-secondary">{bot.status === "on" ? t("mcpAccess.status.on") : `${t("mcpAccess.status.allowed")}${bot.reason ? `: ${t(reasonKey(bot.reason))}` : ""}`}</span>}
                      {locked && <span className="block text-[12px] text-ink-secondary">{t("mcpAccess.notEditable")}</span>}
                      {bot.busy && <span data-mcp-bot-busy className="block text-[12px] text-ink-secondary">{t("mcpAccess.busyNote")}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {hiddenCount > 0 && (
            <label className="mt-2 flex items-center gap-1.5 text-[12px] text-ink-secondary touch:min-h-10">
              <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> {t("mcpAccess.showHidden")}
            </label>
          )}
          {choice.selected.size === 0 && <p role="note" className="mt-2 text-[12px] text-warning">{t("mcpAccess.selectOne")}</p>}
        </div>
      )}
    </div>
  );
}
