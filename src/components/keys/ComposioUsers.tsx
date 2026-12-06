import { useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { appCatalogMemory } from "@/lib/app-catalog-cache";
import { forgetConnectedApps } from "@/lib/connected-apps";
import { appMeta } from "../../../shared/skill-burger/apps";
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
  /** Other Composio users hold apps and the person has not picked one: the Apps page asks which to use. */
  choose?: boolean;
  /** A refresh switched this computer to another user. */
  adopted?: boolean;
  /** A personal key is in use: these are the person's Composio For You apps in this organization. */
  personal?: { orgName: string };
}

interface Organizations { organizations: Array<{ id: string; name: string }>; current: string | null }

/** An app's name as the catalog shows it, else as this app knows it. */
export function composioAppName(slug: string): string {
  return appCatalogMemory()?.cards.find((card) => card.slug === slug)?.label ?? appMeta(slug).label;
}

export function appNames(slugs: readonly string[], nameOf: (slug: string) => string = composioAppName): string {
  return slugs.map(nameOf).join(", ");
}

const appList = (apps: readonly string[]) => appNames(apps);

/** Under the Composio key: which apps of the person's own Composio account this computer uses, and the choice of another
 * set when the account holds several. Shown only to whoever may read it (the route refuses everyone else). */
export function ComposioUsers() {
  const config = useStoreSelector((s) => ({ mode: s.config?.composio?.mode, last4: s.config?.composio?.last4, configured: s.config?.composio?.configured, personal: s.config?.composio?.personal }), sameFields);
  const dispatch = useStoreDispatch();
  const [answer, setAnswer] = useState<ComposioUsersAnswer | null>(null);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const ownKey = config.mode === "self-hosted" && config.configured === true;
  const personal = config.personal;
  const [orgs, setOrgs] = useState<Organizations | null>(null);
  const [orgsProblem, setOrgsProblem] = useState<string | null>(null);
  const [orgsAttempt, setOrgsAttempt] = useState(0);
  const [orgPicked, setOrgPicked] = useState("");

  useEffect(() => {
    const mine = ++generation.current;
    setAnswer(null);
    setProblem(null);
    if (!ownKey) return;
    api("/api/connectors/composio-users")
      .then((next: ComposioUsersAnswer) => { if (mine === generation.current) setAnswer(next); })
      .catch(() => undefined);
  }, [ownKey, config.last4]);

  useEffect(() => {
    setOrgs(null);
    setOrgsProblem(null);
    if (!personal || personal.held) return;
    let alive = true;
    api("/api/connectors/composio-users/organizations")
      .then((next: Organizations) => { if (alive) setOrgs(next); })
      .catch((cause: unknown) => { if (alive) setOrgsProblem(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; };
  }, [personal?.held, personal?.orgName, config.last4, orgsAttempt]);

  const chooseOrganization = async (orgId: string) => {
    if (busy || !orgId) return;
    const mine = ++generation.current;
    setBusy(true);
    setProblem(null);
    try {
      const next: Organizations = await api("/api/connectors/composio-users/organizations", { method: "POST", body: JSON.stringify({ orgId }) });
      if (mine !== generation.current) return;
      setOrgs(next);
      forgetConnectedApps();
      dispatch({ type: "configStatus", config: await api("/api/config") });
    } catch (cause) {
      if (mine === generation.current) setProblem(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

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
  const orgChoices = orgs?.organizations ?? [];
  const orgChoice = orgChoices.find((org) => org.id === orgPicked)?.id ?? orgs?.current ?? orgChoices[0]?.id ?? "";
  const organizationPicker = orgChoices.length > 1 && (
    <div data-composio-organization className="flex flex-wrap items-center gap-2">
      <Select size="sm" aria-label={t("keys.composio.personal.orgLabel")} value={orgChoice} disabled={busy} onChange={(event) => setOrgPicked(event.target.value)}>
        {orgChoices.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
      </Select>
      <button type="button" data-composio-organization-use className="ui-button" disabled={busy || !orgChoice || orgChoice === orgs?.current} onClick={() => void chooseOrganization(orgChoice)}>
        {t("keys.composio.personal.useOrg")}
      </button>
    </div>
  );
  if (personal?.held) {
    return <p data-composio-personal-held className="text-[12px] leading-4 text-warning">{t("keys.composio.personal.held")}</p>;
  }
  if (personal?.choose) {
    return (
      <div data-composio-personal-choose className="flex flex-col gap-1.5 text-[12px] leading-4">
        <p className="text-ink-secondary">{t("keys.composio.personal.choose")}</p>
        {organizationPicker}
        {orgsProblem && (
          <div data-composio-organizations-failed className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p role="alert" className="min-w-0 flex-1 text-danger">{t("keys.composio.personal.orgsFailed", { reason: orgsProblem })}</p>
            <button type="button" data-composio-organizations-retry className="settings-quiet cursor-pointer" onClick={() => setOrgsAttempt((n) => n + 1)}>{t("common.tryAgain")}</button>
          </div>
        )}
        {problem && <p role="alert" className="text-danger">{problem}</p>}
      </div>
    );
  }
  if (personal && answer?.personal && answer.current) {
    const mine = answer.current;
    return (
      <div data-composio-personal className="flex flex-col gap-2 text-[12px] leading-4">
        <p className="text-ink-secondary">
          <span className="block text-ink">{mine.apps.length
            ? t("keys.composio.personal.using", { org: answer.personal.orgName, count: mine.apps.length })
            : t("keys.composio.personal.none", { org: answer.personal.orgName })}</span>
          {mine.apps.length > 0 && <span className="block">{appList(mine.apps)}</span>}
          <span className="block text-ink-tertiary">{t("keys.composio.personal.apart")}</span>
        </p>
        {organizationPicker}
        {mine.overCap.length > 0 && <p data-composio-users-cap className="text-warning">{t("keys.composio.users.overCap", { apps: appList(mine.overCap) })}</p>}
        {problem && <p role="alert" className="text-danger">{problem}</p>}
      </div>
    );
  }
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
      <p data-composio-project-in-use className="text-ink-tertiary">{t("keys.composio.project.inUse")}</p>
      {current.apps.length > 0 && current.foreign && (
        <div data-composio-users-current className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 flex-1 text-ink-secondary">
            <span className="text-ink">{t("keys.composio.users.using", { count: current.apps.length })}</span>
            <span className="block">{appList(current.apps)} · {current.userId}</span>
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
          {chosen && <p className="text-ink-tertiary">{appList(chosen.apps)}</p>}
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
