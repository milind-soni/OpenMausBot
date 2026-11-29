import { SETTINGS_INLINE_INPUT, SettingRow } from "./SettingsPrimitives";
import { cn } from "@/lib/cn";
import { useEffect, useRef, useState } from "react";

import { parseClaudeAutoCompactTokens } from "../../shared/claude-autocompact";
import { api, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const shown = (config: ConfigStatus | null | undefined) => String(config?.context?.claudeAutoCompactTokens ?? "");

/** Where a Claude engine summarizes a long conversation; an empty field keeps each model's default. */
export function ClaudeAutoCompactSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const confirmed = shown(state.config);
  const [value, setValue] = useState(confirmed);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);

  useEffect(() => {
    if (!dirty) setValue(confirmed);
  }, [confirmed, dirty]);

  const save = async () => {
    if (!dirty || saveInFlight.current) return;
    const tokens = parseClaudeAutoCompactTokens(value);
    if (tokens === undefined) {
      setError(t("settings.claudeCompact.range"));
      return;
    }
    saveInFlight.current = true;
    setSaving(true);
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PUT",
        body: JSON.stringify({ context: { claudeAutoCompactTokens: tokens } }),
      });
      dispatch({ type: "configStatus", config });
      setValue(shown(config));
      setDirty(false);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.claudeCompact.error"));
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <SettingRow title={t("settings.limits.claudeCompact")} subtitle={t("settings.limits.claudeCompactLine")}
      message={error ? <span id="claude-autocompact-error" role="alert" className="text-danger">{error}</span> : undefined}>
      <span className="flex w-[160px] items-center gap-2 text-[13px] leading-5 text-ink-secondary">
        <input
          id="claude-autocompact"
          type="text"
          inputMode="numeric"
          value={value}
          placeholder={t("settings.claudeCompact.default")}
          disabled={saving}
          aria-label={t("settings.limits.claudeCompact")}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "claude-autocompact-error" : undefined}
          title={t("settings.claudeCompact.help")}
          onChange={(event) => {
            setValue(event.target.value);
            setDirty(true);
            setError("");
          }}
          onBlur={() => void save()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          className={cn(SETTINGS_INLINE_INPUT, "w-auto min-w-0 flex-1", error && "border-danger/60")}
        />
        {t("settings.claudeCompact.tokens")}
      </span>
    </SettingRow>
  );
}
