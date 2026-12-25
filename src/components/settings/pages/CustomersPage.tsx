import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Customer, CustomerChanged } from "../../../../shared/customers";
import { useSettledView } from "@/hooks/use-settled-view";
import { DOCS_URL, SDK_PLAN_URL } from "@/lib/app-links";
import { activityLine, customerAccess, customerName, dotted, twinOf, type ShownCustomers } from "@/lib/customers";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import { AddCustomerDialog } from "../../customers/AddCustomerDialog";
import { AccessWord, CustomerBotIcon, CustomerDetail } from "../../customers/CustomerDetail";
import { showNewKeys } from "../../customers/KeysDialog";
import { useCustomers } from "../../customers/use-customers";
import { CommandLine, LearnMore, SettingRow, SettingsEmptyRow, SettingsGroup, SettingsLinkRow, SettingsRows } from "../../SettingsPrimitives";
import { UndoToast, useUndoToast } from "../../UndoToast";
import { SettingsSkeletonCard, SettingsUnreachable } from "../SettingsStates";
import { useSettingsShell } from "../settings-shell";

const GUIDE_URL = `${DOCS_URL}/platform-operators.md#from-the-app`;
const COMMAND_URL = `${DOCS_URL}/platform-operators.md#on-the-server-itself`;
const SANDBOX_URL = `${DOCS_URL}/platform-operators.md#keep-bots-away-from-your-customers-keys`;
const NOTE = "rounded-xl border border-hairline/40 bg-card px-4 py-3 text-[13px] leading-[18px] text-ink";

/** An admin who may only look: how to get a sign-in that may change things. */
function LookOnly({ view }: { view: ShownCustomers }) {
  const { locked, command, adminOrigin } = view;
  return (
    <div data-customers-locked={locked} role="note" className={cn(NOTE, "flex flex-col gap-2")}>
      {locked === "admin_origin_required" && adminOrigin ? <p>{t("customers.locked.origin")} <LearnMore href={adminOrigin} label={adminOrigin} /></p>
        : locked === "confirm_on_server" && command ? <p>{t("customers.locked.run")}</p>
          : <p>{t(locked === "own_page_required" ? "customers.locked.ownPage" : locked === "https_required" ? "customers.locked.https" : "customers.locked.confirm")} <LearnMore href={GUIDE_URL} /></p>}
      {command && <>{locked === "admin_origin_required" && <p>{t("customers.locked.originRun")}</p>}<CommandLine command={command} copyLabel={t("customers.locked.copy")} /></>}
    </div>
  );
}

function botNames(customer: Customer): string {
  const names = customer.bots.map((bot) => bot.name);
  return names.length > 2 ? t("customers.bots", { count: names.length }) : names.join(", ");
}

function CustomerRow({ customer, twin, onOpen }: { customer: Customer; twin: string | null; onOpen: (id: string) => void }) {
  const { id, bots } = customer;
  const title = customerName(customer);
  const leading = <CustomerBotIcon botId={bots[0]!.botId} name={bots[0]!.name} />;
  const subtitle = dotted([twin && t("customers.twin", { other: twin }), botNames(customer), activityLine(bots)]);
  const access = <AccessWord access={customerAccess(bots)} />;
  if (id === null) return <SettingRow title={title} subtitle={subtitle} leading={leading} message={t(customer.nameLost ? "customers.nameLostLine" : "customers.unlinkedLine")}>{access}</SettingRow>;
  return <SettingsLinkRow title={title} subtitle={subtitle} leading={leading} value={access} onClick={() => onOpen(id)} data={{ "data-customer": id }} />;
}

function Places({ view }: { view: ShownCustomers }) {
  const full = view.used >= view.limit;
  const words = view.licensed ? full ? "settings.licence.customersFull" : null : view.used > 1 ? "settings.licence.customersLapsed" : "settings.licence.customersFree";
  return <>
    {words && <span className="block">{t(words)} <LearnMore href={SDK_PLAN_URL} label={t(view.licensed ? "settings.licence.customersMore" : "settings.licence.customersPlan")} /></span>}
    {view.customers.length > 0 && <span className="block">{t("customers.window")} {view.backupAt === undefined ? t("customers.noBackup") : t("customers.backup", { when: localizedRelativeTime(view.backupAt, activeLocale()) })}</span>}
  </>;
}

export function CustomersPage() {
  const { place, go, setSub, setHeaderAction } = useSettingsShell();
  const [open, setOpen] = useState<string | null>(null);
  const { view, load, show } = useCustomers(open);
  const [adding, setAdding] = useState(false);
  const [restored, setRestored] = useState(0);

  const shown = view && view !== "failed" && view.shown ? view : null;
  const current = shown?.customers.find((customer): customer is Customer & { id: string } => customer.id !== null && customer.id === open) ?? null;
  const back = useCallback(() => { setOpen(null); load(); }, [load]);
  const currentId = current?.id ?? null;
  // One that is gone stays closed, also when a later list has its ID again.
  useEffect(() => { if (shown && !currentId) setOpen(null); }, [shown, currentId]);
  useEffect(() => {
    if (!currentId) return;
    document.querySelector("[data-settings-scroll]")?.scrollTo?.({ top: 0 });
    setSub?.({ title: currentId, back: t("customers.title"), onBack: back });
    return () => setSub?.(null);
  }, [setSub, currentId, back]);
  // Back in the list, the keyboard goes on at the row it came from, or at the first thing there when that customer is gone.
  const left = useRef<string | null>(null);
  useEffect(() => {
    const from = left.current, at = document.activeElement;
    left.current = currentId;
    if (currentId || !from || at && at !== document.body && !at.matches("[data-settings-sub-back]")) return;
    const list = document.querySelector("[data-settings-block=customers]");
    (list?.querySelector<HTMLElement>(`[data-customer="${CSS.escape(from)}"]`) ?? list?.querySelector<HTMLElement>("button, a"))?.focus();
  }, [currentId]);

  // Coming back with the Back button closes the open step. The second begins when there is something to press.
  const settledView = useSettledView(shown !== null && !shown.locked, () => { setAdding(false); setRestored((times) => times + 1); });
  const [toast, showToast] = useUndoToast();
  /** A press this page doesn't take yet is never made up for later: the person is asked to press again. */
  const settled = useCallback(() => {
    const takes = settledView();
    showToast(takes ? null : { text: t("customers.pressAgain") });
    return takes;
  }, [settledView, showToast]);

  const canAdd = shown !== null && !shown.locked && shown.used < shown.limit;
  const add = useMemo(() => <button type="button" data-add-customer-open="" className="ui-button ui-button-primary ui-button-sm shrink-0" onClick={() => { if (settled()) setAdding(true); }}>{t("customers.add")}</button>, [settled]);
  const listed = (shown?.customers.length ?? 0) > 0;
  useLayoutEffect(() => {
    if (!setHeaderAction || !canAdd || !listed) return;
    setHeaderAction(add);
    return () => setHeaderAction(null);
  }, [setHeaderAction, canAdd, listed, add]);

  const changed = (customer: string, next: CustomerChanged) => {
    show(next.view);
    showNewKeys(customer, next);
  };

  if (view === null) return <SettingsSkeletonCard place={place.name} />;
  if (view === "failed") return <SettingsUnreachable place={place.name} onRetry={load} />;
  return <>
    {shown?.sandboxOff && <p data-customers-sandbox-off="" className={NOTE}>{t("customers.sandboxOff")} <LearnMore href={SANDBOX_URL} /></p>}
    {shown?.locked && <LookOnly view={shown} />}
    {current ? <CustomerDetail key={`${current.id} ${restored}`} customer={current} twin={twinOf(current.id, shown!.customers)} locked={shown?.locked !== null} settled={settled} load={load} onChanged={(next) => changed(current.id, next)} />
      : <SettingsGroup label={shown?.licensed ? t("customers.count", { used: shown.used, limit: shown.limit }) : undefined} block="customers" footnote={shown ? <Places view={shown} /> : undefined}>
        <SettingsRows icons={listed}>
          {listed ? shown!.customers.map((customer) => <CustomerRow key={customer.id ?? (customer.nameLost ? "lost" : "unlinked")} customer={customer} twin={customer.id === null ? null : twinOf(customer.id, shown!.customers)} onOpen={setOpen} />)
            : shown ? <SettingsEmptyRow><span className="flex flex-1 flex-wrap items-center justify-between gap-3"><span className="min-w-[min(100%,14rem)] flex-1">{t("customers.empty")}</span>{canAdd && add}</span></SettingsEmptyRow>
              // Without a licence the server takes no customer from here once its only one is gone.
              : <SettingsEmptyRow><span data-customers-none="">{t("customers.none")} <LearnMore href={COMMAND_URL} /></span></SettingsEmptyRow>}
        </SettingsRows>
      </SettingsGroup>}
    {adding && shown && <AddCustomerDialog view={shown} settled={settled} load={load} onClose={() => setAdding(false)} onSetUpAi={() => { setAdding(false); go("ai"); }}
      onAdded={(added, customer) => { setAdding(false); setOpen(customer); changed(customer, added); }} />}
    <UndoToast toast={toast} onDone={() => showToast(null)} />
  </>;
}
