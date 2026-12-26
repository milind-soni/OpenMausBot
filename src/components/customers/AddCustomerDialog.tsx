import { useMemo, useState, type FormEvent } from "react";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import type { AddCustomerRequest, CustomerChanged } from "../../../shared/customers";
import { answerLost, changeCustomers, CUSTOMER_ID, customerModels, refusalWords, twinOf, type ShownCustomers } from "@/lib/customers";
import { t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";
import { Select } from "../Select";
import { SettingsDialog } from "../settings/SettingsDialog";
import { SETTINGS_INPUT, SettingsField } from "../SettingsPrimitives";

/** `instance model`: an instance's ID has no space in it. */
const pick = (instanceId: string, model: string) => `${instanceId} ${model}`;

/** `settled`: use-settled-view.ts. `load` reads the list again. */
export function AddCustomerDialog({ view, settled, load, onClose, onAdded, onSetUpAi }: { view: ShownCustomers; settled: () => boolean; load: () => void; onClose: () => void; onAdded: (added: CustomerChanged, customer: string) => void; onSetUpAi: () => void }) {
  const instances = useStoreSelector((state) => state.instances);
  const preferred = useStoreSelector((state) => state.bots[0]?.modelSelection);
  const { groups, cannot } = useMemo(() => customerModels(instances, view.engines), [instances, view.engines]);
  const first = groups.find((group) => group.instanceId === preferred?.instanceId) ?? groups[0];
  const usual = first?.models.find((model) => model.id === preferred?.model) ?? first?.models.find((model) => model.id === instances.find((one) => one.instanceId === first.instanceId)?.models.default) ?? first?.models[0];
  const [customer, setCustomer] = useState("");
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = customer.trim();
  const wrongId = id === "" ? null : !CUSTOMER_ID.test(id) ? "customers.form.idWrong" : view.customers.some((one) => one.id === id) ? "customers.error.exists" : null;
  const twin = id === "" ? null : twinOf(id, view.customers);
  const model = chosen ?? (first && usual ? pick(first.instanceId, usual.id) : "");
  const ready = id !== "" && !wrongId && name.trim() !== "" && model !== "";

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy || !settled()) return;
    setBusy(true);
    setError(null);
    const [instanceId = "", ...rest] = model.split(" ");
    const request: AddCustomerRequest = { customer: id, name: name.trim(), ...(instructions.trim() ? { instructions: instructions.trim() } : {}), modelSelection: { instanceId, model: rest.join(" ") } };
    try {
      onAdded(await changeCustomers("/api/customers", request), id);
    } catch (failure) {
      setError(refusalWords(failure, t("customers.error.lostAdd", { customer: id })));
      if (answerLost(failure)) load();
      setBusy(false);
    }
  };

  if (!groups.length) {
    return (
      <SettingsDialog title={t("customers.add")} onClose={onClose}
        footer={<button type="button" className="ui-button ui-button-primary" onClick={onSetUpAi}>{t("customers.model.setUp")}</button>}>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("customers.model.none")}</p>
        {cannot.length > 0 && <ul className="flex flex-col gap-1 text-[13px] leading-[18px] text-ink-secondary">{cannot.map((one) => <li key={one.name}>{one.name}: {one.why}</li>)}</ul>}
      </SettingsDialog>
    );
  }
  return (
    <SettingsDialog title={t("customers.add")} busy={busy} onClose={() => { if (!busy) onClose(); }}>
      <form data-add-customer="" className="flex flex-col gap-4" onSubmit={(event) => void add(event)}>
        <SettingsField label={t("customers.form.id")} hint={wrongId ? <span role="alert" className="text-danger">{t(wrongId)}</span>
          : twin ? <span role="alert" data-customer-twin="" className="text-warning">{t("customers.form.twin", { other: twin })}</span> : t("customers.form.idHint")}>
          <input className={SETTINGS_INPUT} value={customer} maxLength={96} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} aria-invalid={wrongId !== null || undefined} onChange={(event) => setCustomer(event.target.value)} />
        </SettingsField>
        <SettingsField label={t("customers.form.bot")}>
          <input className={SETTINGS_INPUT} value={name} maxLength={BOT_PROFILE_LIMITS.name} autoComplete="off" disabled={busy} onChange={(event) => setName(event.target.value)} />
        </SettingsField>
        <SettingsField label={t("customers.form.instructions")}>
          <textarea className={`${SETTINGS_INPUT} h-24 resize-y py-1.5`} value={instructions} maxLength={BOT_PROFILE_LIMITS.soul} disabled={busy} placeholder={t("customers.form.instructionsHint")} onChange={(event) => setInstructions(event.target.value)} />
        </SettingsField>
        <SettingsField label={t("customers.form.model")}>
          <Select value={model} disabled={busy} onChange={(event) => setChosen(event.target.value)}>
            {groups.map((group) => <optgroup key={group.instanceId} label={group.name}>{group.models.map((one) => <option key={one.id} value={pick(group.instanceId, one.id)}>{one.label}</option>)}</optgroup>)}
            {cannot.length > 0 && <optgroup label={t("customers.model.unusable")}>{cannot.map((one) => <option key={one.name} value={`- ${one.name}`} disabled>{one.name}: {one.why}</option>)}</optgroup>}
          </Select>
        </SettingsField>
        {error && <p role="alert" className="text-[13px] leading-[18px] text-danger">{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" className="ui-button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="ui-button ui-button-primary" disabled={!ready || busy}>{t(busy ? "customers.form.adding" : "customers.add")}</button>
        </div>
      </form>
    </SettingsDialog>
  );
}
