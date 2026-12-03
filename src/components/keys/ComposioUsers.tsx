import { useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { Select } from "../Select";

interface UserApps { userId: string; apps: string[]; accounts: number; overCap: string[] }

export interface ComposioUsersAnswer {
  available: boolean;
  current?: UserApps & { foreign: boolean };
  others?: UserApps[];
  previous?: string;
  truncated?: boolean;
  unattributed?: boolean;
  unaligned?: string[];
}

const appList = (apps: readonly string[]) => apps.join(", ");

/** Under the Composio key: which apps of the person's own Composio account this computer uses, and the choice of another
 * set when the account holds several. Shown only to whoever may read it (the route refuses everyone else). */
export function ComposioUsers() {
  const config = useStoreSelector((s) => ({ mode: s.config?.composio?.mode, last4: s.config?.composio?.last4, configured: s.config?.composio?.configured }), sameFields);
  const dispatch = useStoreDispatch();
  const [answer, setAnswer] = useState<ComposioUsersAnswer | null>(null);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const ownKey = config.mode === "self-hosted" && config.configured === true;

  useEffect(() => {
    const mine = ++generation.current;
    setAnswer(null);
    setProblem(null);
    if (!ownKey) return;
    api("/api/connectors/composio-users")
      .then((next: ComposioUsersAnswer) => { if (mine === generation.current) setAnswer(next); })
      .catch(() => undefined);
  }, [ownKey, config.last4]);

  const others = answer?.others ?? [];
  const chosen = others.find((user) => user.userId === picked) ?? others[0];
  const choice = chosen?.userId ?? "";

  const use = async (userId: string) => {
    if (busy || !userId) return;
    const mine = ++generation.current;
    setBusy(true);
    setProblem(null);
    try {
      const next: ComposioUsersAnswer = await api("/api/connectors/composio-users", { method: "POST", body: JSON.stringify({ userId }) });
      if (mine === generation.current) setAnswer(next);
    } catch (cause) {
      if (mine === generation.current) setProblem(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const openApps = (
    <button type="button" className="settings-quiet cursor-pointer" onClick={() => dispatch({ type: "togglePlugins", open: true, surface: "apps" })}>
      {t("keys.composio.users.openApps")}
    </button>
  );
  if (config.mode === "unavailable") {
    return (
      <div data-composio-users-connect className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-4">
        <p className="min-w-0 flex-1 text-ink-secondary">{t("keys.composio.users.connectHint")}</p>
        {openApps}
      </div>
    );
  }
  if (!answer?.available || !answer.current) return null;
  const { current } = answer;
  const nothing = current.apps.length === 0 && others.length === 0 && !answer.truncated && !answer.unattributed;

  return (
    <div data-composio-users className="flex flex-col gap-2 text-[12px] leading-4">
      {current.apps.length > 0 && current.foreign && (
        <div data-composio-users-current className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 flex-1 text-ink-secondary">
            <span className="text-ink">{t("keys.composio.users.using", { count: current.apps.length })}</span>
            <span className="block truncate" title={appList(current.apps)}>{appList(current.apps)} · {current.userId}</span>
          </p>
          {answer.previous && (
            <button type="button" data-composio-users-back className="settings-quiet cursor-pointer" disabled={busy} onClick={() => void use(answer.previous!)}>
              {t("keys.composio.users.switchBack")}
            </button>
          )}
        </div>
      )}
      {others.length > 0 && (
        <div data-composio-users-pick className="flex flex-col gap-1.5">
          <p className="text-ink-secondary">{t(current.apps.length ? "keys.composio.users.alsoHeld" : "keys.composio.users.held")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Select size="sm" aria-label={t("keys.composio.users.pickLabel")} value={choice} disabled={busy} onChange={(event) => setPicked(event.target.value)}>
              {others.map((user) => (
                <option key={user.userId} value={user.userId}>{t("keys.composio.users.option", { count: user.apps.length, user: user.userId })}</option>
              ))}
            </Select>
            <button type="button" data-composio-users-use className="ui-button" disabled={busy || !choice} onClick={() => void use(choice)}>
              {t("keys.composio.users.use")}
            </button>
          </div>
          {chosen && <p className="truncate text-ink-tertiary" title={appList(chosen.apps)}>{appList(chosen.apps)}</p>}
          {chosen && chosen.overCap.length > 0 && <p data-composio-users-cap className="text-warning">{t("keys.composio.users.overCap", { apps: appList(chosen.overCap) })}</p>}
        </div>
      )}
      {!current.foreign && current.apps.length === 0 && answer.previous && others.every((user) => user.userId !== answer.previous) && (
        <button type="button" data-composio-users-back className="settings-quiet cursor-pointer self-start" disabled={busy} onClick={() => void use(answer.previous!)}>
          {t("keys.composio.users.switchBack")}
        </button>
      )}
      {nothing && (
        <div data-composio-users-none className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 flex-1 text-ink-secondary">{t("keys.composio.users.none")}</p>
          {openApps}
        </div>
      )}
      {current.overCap.length > 0 && <p data-composio-users-cap className="text-warning">{t("keys.composio.users.overCap", { apps: appList(current.overCap) })}</p>}
      {answer.unaligned?.length ? <p className="text-warning">{t("keys.composio.users.unaligned", { apps: appList(answer.unaligned) })}</p> : null}
      {answer.truncated && <p className="text-ink-tertiary">{t("keys.composio.users.truncated")}</p>}
      {answer.unattributed && <p className="text-ink-tertiary">{t("keys.composio.users.unattributed")}</p>}
      {problem && <p role="alert" className="text-danger">{problem}</p>}
    </div>
  );
}
