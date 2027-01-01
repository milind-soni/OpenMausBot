// Which connected account a routine's mail and calendar checks read, for an app where its bot may use several. The
// routine's runs read and draft in the same account. "Automatic" keeps reading the account the checks read first.
import { useEffect, useState } from "react";
import { AtSign } from "lucide-react";

import { preloadConnectedApps } from "@/lib/connected-apps";
import type { ConnectorStatus } from "@/lib/connector-status";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { accountTitle } from "../../../shared/connector-account-link";
import { accountLimit, type ConnectorScopes } from "../../../shared/connector-scopes";
import type { RoutineCheck, RoutineCheckAccounts, RoutineCheckApp } from "../../../shared/routines";
import { Select } from "../Select";

const ACTIVE = /^active$/i;
const ROWS: ReadonlyArray<{ app: RoutineCheckApp; check: RoutineCheck; label: LocaleKey }> = [
  { app: "gmail", check: "mail", label: "routines.accounts.mail" },
  { app: "outlook", check: "mail", label: "routines.accounts.outlook" },
  { app: "googlecalendar", check: "calendar", label: "routines.accounts.calendar" },
];

export interface CheckAccountRow {
  app: RoutineCheckApp;
  /** catalog key of the row's label */
  label: LocaleKey;
  options: Array<{ id: string; label: string }>;
}

/** One row per app these checks read where the bot may use more than one active account, or where an account is chosen
 * already (so it can be set back to Automatic). A chosen account that is no longer one of them stays listed, marked. */
export function checkAccountRows(checks: readonly RoutineCheck[], services: Record<string, ConnectorStatus>,
  scopes: ConnectorScopes | undefined, value: RoutineCheckAccounts): CheckAccountRow[] {
  return ROWS.filter((row) => checks.includes(row.check)).flatMap(({ app, label }) => {
    const accounts = services[app]?.accounts ?? [];
    const allowed = accountLimit(scopes, app);
    const usable = accounts.filter((account) => ACTIVE.test(account.status) && (!allowed || allowed.includes(account.id)));
    const chosen = value[app];
    if (usable.length < 2 && chosen === undefined) return [];
    const options = usable.map((account) => ({ id: account.id, label: accountTitle(account, accounts) }));
    if (chosen !== undefined && !usable.some((account) => account.id === chosen)) {
      const known = accounts.find((account) => account.id === chosen);
      options.push({ id: chosen, label: t("routines.accounts.unavailable", { account: known ? accountTitle(known, accounts) : chosen }) });
    }
    return [{ app, label, options }];
  });
}

export function RoutineCheckAccountsField({ checks, scopes, value, onChange }: {
  checks: readonly RoutineCheck[];
  scopes: ConnectorScopes | undefined;
  value: RoutineCheckAccounts;
  onChange: (value: RoutineCheckAccounts) => void;
}) {
  const [services, setServices] = useState<Record<string, ConnectorStatus> | null>(null);
  useEffect(() => {
    let live = true;
    preloadConnectedApps().then((inventory) => { if (live) setServices(inventory.services); }, () => {});
    return () => { live = false; };
  }, []);
  const rows = services ? checkAccountRows(checks, services, scopes, value) : [];
  if (!rows.length) return null;
  const choose = (app: RoutineCheckApp, id: string) => {
    const next = { ...value };
    if (id) next[app] = id;
    else delete next[app];
    onChange(next);
  };
  return (
    <div className="flex items-start gap-4" data-testid="routine-check-accounts">
      <AtSign size={18} className="mt-2.5 shrink-0 text-ink-secondary" />
      <div className="min-w-0 flex-1 space-y-2">
        {rows.map((row) => (
          <label key={row.app} className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
            <span className="font-medium">{t(row.label)}</span>
            <Select aria-label={t(row.label)} value={value[row.app] ?? ""} onChange={(event) => choose(row.app, event.target.value)}>
              <option value="">{t("routines.accounts.automatic")}</option>
              {row.options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </Select>
          </label>
        ))}
        <p className="text-[11px] leading-relaxed text-ink-secondary">{t("routines.accounts.help")}</p>
      </div>
    </div>
  );
}
