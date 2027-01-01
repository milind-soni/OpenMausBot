import { useEffect, useState } from "react";

import { appTriggerApi, useAppTriggers, type AppEventCatalog, type AppTrigger } from "@/lib/app-triggers";
import { t } from "@/lib/i18n";
import type { Failure } from "../team/TeamPageRow";

type Account = AppEventCatalog["apps"][number]["accounts"][number];

/** The accounts its bot may use, and the one it is on even when that can't be used any more. Only that one until the
 *  others are known, and on a server that can't change it. A failed read is told only to a person who has to choose. */
export function useAccountChoices(trigger: AppTrigger | undefined): { accounts: Account[]; unread: Failure | null } {
  const canChange = useAppTriggers().service?.changesAccount === true;
  const botId = trigger?.botId, app = trigger?.app;
  const [usable, setUsable] = useState<Account[]>([]);
  const [failed, setFailed] = useState(false);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    if (!canChange || !botId || !app) return;
    let alive = true;
    setFailed(false);
    appTriggerApi.events(botId, app).then(
      ({ apps }) => { if (alive) setUsable(apps.find((entry) => entry.app === app)?.accounts ?? []); },
      () => { if (alive) setFailed(true); },
    );
    return () => { alive = false; };
  }, [app, botId, canChange, reads]);
  if (!trigger) return { accounts: usable, unread: null };
  const mustChoose = trigger.problem?.kind === "reconnect" && trigger.problem.chooseAccount === true;
  return {
    accounts: usable.some(({ id }) => id === trigger.accountId) ? usable
      : [{ id: trigger.accountId, alias: t("routines.accounts.unavailable", { account: trigger.accountLabel ?? trigger.accountId }) }, ...usable],
    unread: failed && mustChoose ? { text: t("automations.editor.appEvent.accountsUnread", { app: trigger.appName }), again: () => setReads((count) => count + 1) } : null,
  };
}
