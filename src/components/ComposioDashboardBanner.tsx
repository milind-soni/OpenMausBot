import { useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { appNames, type ComposioUsersAnswer } from "./keys/ComposioUsers";

/** On the Apps page, with the person's own Composio key: reads who holds the project's apps again (the server keeps one
 * read for a few minutes) and, while other Composio users hold apps and the person has not picked one, lists each with its
 * apps so the person chooses whose this computer uses. With a personal key it says the apps are their Composio For You ones. */
export function ComposioDashboardBanner({ active, onSwitched, nameOf }: { active: boolean; onSwitched: () => void; nameOf: (slug: string) => string }) {
  const [answer, setAnswer] = useState<ComposioUsersAnswer | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const switched = useRef(onSwitched);
  switched.current = onSwitched;

  useEffect(() => {
    if (!active) return;
    let alive = true;
    api("/api/connectors/composio-users/refresh", { method: "POST" })
      .then((next: ComposioUsersAnswer) => {
        if (!alive) return;
        setAnswer(next);
        if (next.adopted) switched.current();
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [active]);

  const users = answer?.available && answer.choose ? answer.others ?? [] : [];
  if (active && answer?.available && answer.personal) {
    return (
      <p data-composio-personal-banner className="mb-3 rounded-xl bg-control/50 px-4 py-3 text-[13px] text-ink-secondary">
        {t("connectors.composioPersonal.using", { org: answer.personal.orgName })}
      </p>
    );
  }
  if (!active || !users.length) return null;

  const use = async (userId: string) => {
    setBusy(userId);
    setProblem(null);
    try {
      setAnswer(await api("/api/connectors/composio-users", { method: "POST", body: JSON.stringify({ userId }) }));
      switched.current();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-composio-dashboard-banner className="mb-3 flex flex-col gap-2 rounded-xl bg-control/50 px-4 py-3 text-[13px] text-ink-secondary">
      <p>
        <span className="block text-ink">{t("connectors.composioDashboard.title")}</span>
        <span className="block">{t("connectors.composioDashboard.hint")}</span>
      </p>
      <ul className="flex flex-col gap-2">
        {users.map((user) => (
          <li key={user.userId} data-composio-dashboard-user={user.userId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="min-w-[12rem] flex-1">
              <span className="block text-ink">{t("connectors.composioDashboard.user", { user: user.userId, count: user.apps.length })}</span>
              <span className="block">{appNames(user.apps, nameOf)}</span>
            </p>
            <button type="button" data-composio-dashboard-use className="ui-button" disabled={busy !== null} onClick={() => void use(user.userId)}>
              {busy === user.userId ? t("connectors.composioDashboard.switching") : t("connectors.composioDashboard.use")}
            </button>
          </li>
        ))}
      </ul>
      {problem && <p role="alert" className="text-danger">{problem}</p>}
    </div>
  );
}
