import { useState } from "react";

import { api, type InstanceInfo } from "@/state/store";
import { useShowInstances } from "@/state/use-show-instances";
import { t } from "@/lib/i18n";
import { modelOptionLabel } from "@/lib/model-label";

/** Which of a provider's own models its pickers list. A model left out is still found by search, and a bot using it keeps it. */
export function EngineModelChoices({ instance }: { instance: InstanceInfo }) {
  const showInstances = useShowInstances();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const models = instance.models.options.filter((option) => !option.custom);
  if (models.length < 2) return null;
  const hidden = new Set(instance.hiddenModels ?? []);
  const shownCount = models.filter((option) => !hidden.has(option.id)).length;

  const toggle = (id: string, show: boolean) => {
    if (saving) return;
    const next = new Set(hidden);
    if (show) next.delete(id);
    else next.add(id);
    setSaving(true);
    setError(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "PATCH", body: JSON.stringify({ hiddenModels: [...next] }) })
      .then((answer) => showInstances(answer).catch(() => {}))
      .catch((e: Error) => setError(e.message))
      .finally(() => setSaving(false));
  };

  return (
    <div className="mt-3" data-engine-models={instance.instanceId}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}
        className="text-[12px] text-ink-secondary hover:text-ink">
        {t("engines.models.choose", { shown: String(shownCount), count: String(models.length) })}
      </button>
      {open && (
        <fieldset className="mt-2 flex flex-col gap-1.5" disabled={saving}>
          <legend className="mb-1 text-[12px] leading-snug text-ink-tertiary">{t("engines.models.hint")}</legend>
          {models.map((option) => {
            const shown = !hidden.has(option.id);
            return (
              <label key={option.id} className="flex items-center gap-2 text-[13px] text-ink">
                <input type="checkbox" checked={shown} disabled={shown && shownCount === 1}
                  onChange={(event) => toggle(option.id, event.target.checked)} />
                <span className="min-w-0 truncate">{modelOptionLabel(option)}</span>
              </label>
            );
          })}
        </fieldset>
      )}
      {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
    </div>
  );
}
