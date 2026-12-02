import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, SlidersHorizontal, X } from "lucide-react";

import type { DepartmentBotDefaults } from "../../shared/departments";
import { saveDepartmentDefaults } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Select } from "./Select";

const MODEL_SEP = "::";

export function DepartmentDefaultsDialog({ section, onClose }: { section: string; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const state = useStoreSelector(
    (s) => ({ departmentMeta: s.departmentMeta, instances: s.instances, mcpServers: s.mcpServers }),
    sameFields,
  );
  const existing = state.departmentMeta.defaults?.[section];
  const [approvalMode, setApprovalMode] = useState<"" | "ask" | "auto">(existing?.approvalMode ?? "");
  const [modelValue, setModelValue] = useState<string>(
    existing?.modelSelection ? `${existing.modelSelection.instanceId}${MODEL_SEP}${existing.modelSelection.model}` : "",
  );
  const [soul, setSoul] = useState(existing?.soul ?? "");
  const [mcpServers, setMcpServers] = useState<string[]>(existing?.mcpServers ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const firstRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus();
    };
  }, [onClose]);

  const modelChoices = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    for (const instance of state.instances) {
      for (const model of instance.models?.options ?? []) {
        list.push({
          value: `${instance.instanceId}${MODEL_SEP}${model.id}`,
          label: `${instance.name || instance.instanceId} · ${model.label || model.id}`,
        });
      }
    }
    return list;
  }, [state.instances]);

  const availableMcp = useMemo(() => Object.keys(state.mcpServers ?? {}).sort(), [state.mcpServers]);

  const toggleMcp = (name: string) => {
    setMcpServers((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
  };

  const handleSave = async () => {
    setSaving(true);
    setError("");
    try {
      const payload: {
        modelSelection: DepartmentBotDefaults["modelSelection"] | null;
        approvalMode: DepartmentBotDefaults["approvalMode"] | null;
        mcpServers: string[] | null;
        soul: string | null;
      } = {
        approvalMode: approvalMode || null,
        modelSelection: null,
        mcpServers: mcpServers.length > 0 ? mcpServers : null,
        soul: soul.trim() ? soul.trim() : null,
      };
      if (modelValue) {
        const idx = modelValue.indexOf(MODEL_SEP);
        if (idx > 0) {
          payload.modelSelection = {
            instanceId: modelValue.slice(0, idx),
            model: modelValue.slice(idx + MODEL_SEP.length),
          };
        }
      }
      const res = await saveDepartmentDefaults(section, payload);
      dispatch({ type: "departmentMeta", departmentMeta: res.departmentMeta });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("team.defaults.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("team.defaults.title", { department: section })}
      data-department-defaults-dialog={section}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-2xl border border-hairline bg-panel shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-hairline/60 px-5 py-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold text-ink">
              <SlidersHorizontal size={16} aria-hidden="true" className="text-ink-secondary" />
              {t("team.defaults.title", { department: section })}
            </h2>
            <p className="mt-1 text-[12px] leading-4 text-ink-secondary">{t("team.defaults.subtitle")}</p>
          </div>
          <button
            type="button"
            aria-label={t("common.close")}
            className="rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {error && <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p>}

          <label className="block text-[13px] text-ink-secondary">
            {t("team.defaults.approvalLabel")}
            <Select
              ref={firstRef}
              size="lg"
              className="mt-1.5 w-full"
              value={approvalMode}
              onChange={(event) => setApprovalMode(event.target.value as "" | "ask" | "auto")}
            >
              <option value="">{t("team.defaults.inherit")}</option>
              <option value="ask">{t("team.defaults.approvalAsk")}</option>
              <option value="auto">{t("team.defaults.approvalAuto")}</option>
            </Select>
          </label>

          {modelChoices.length > 0 && (
            <label className="block text-[13px] text-ink-secondary">
              {t("team.defaults.modelLabel")}
              <Select
                size="lg"
                className="mt-1.5 w-full"
                value={modelValue}
                onChange={(event) => setModelValue(event.target.value)}
              >
                <option value="">{t("team.defaults.inherit")}</option>
                {modelChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>{choice.label}</option>
                ))}
              </Select>
            </label>
          )}

          {availableMcp.length > 0 && (
            <div>
              <span className="block text-[13px] text-ink-secondary">{t("team.defaults.mcpLabel")}</span>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {availableMcp.map((name) => {
                  const checked = mcpServers.includes(name);
                  return (
                    <label key={name} className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline px-2.5 py-1.5 text-[12px] text-ink hover:bg-raised/60">
                      <input type="checkbox" checked={checked} onChange={() => toggleMcp(name)} />
                      <span>{name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <label className="block text-[13px] text-ink-secondary">
            {t("team.defaults.soulLabel")}
            <textarea
              rows={4}
              value={soul}
              onChange={(event) => setSoul(event.target.value)}
              placeholder={t("team.defaults.soulPlaceholder")}
              className="mt-1.5 w-full rounded-xl border border-hairline bg-canvas px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary/60 focus:border-accent focus:outline-none"
            />
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-hairline/60 px-5 py-3">
          <button
            type="button"
            className="rounded-lg border border-hairline px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"
            onClick={onClose}
            disabled={saving}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-department-defaults-save=""
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-accent-fg hover:bg-accent/90 disabled:opacity-50"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            {t("common.save")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
