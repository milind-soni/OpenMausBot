import { useState } from "react";

import { botOwner } from "../../../shared/bot-owner";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { useTeamShell } from "@/lib/team-shell";
import { HEADER_BUTTON } from "../team/look";
import { failureOf } from "../team/TeamPageRow";

type Asked = Array<{ email: string; name: string }>;

/** "Ask Ada to chat" for a team bot this person can only view: its owner gets an Allow / Not now card in their inbox (the
 * admins, when nobody on the team owns it), and Allow lets this person chat at once. */
export function AskToChat({ bot }: { bot: Pick<Bot, "id" | "createdBy" | "reportsTo" | "defaultBot" | "accessAsked"> }) {
  const team = useTeamPeople(), shell = useTeamShell();
  const [answered, setAnswered] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const waiting = shell ? bot.accessAsked : undefined;
  if (waiting && answered) setAnswered(null);
  if (!team) return null;
  const ownerEmail = botOwner(bot);
  const owner = team.people.find((person) => person.email === ownerEmail);
  const asked = waiting ?? answered, whom = asked?.length === 1 ? asked[0]! : t("botAccess.theAdmins");
  if (asked) return <span role="status" data-ask-to-chat="asked" className={shell ? "pe-3" : "shrink-0 text-[13px] text-ink-secondary"}>{t(shell ? "botAccess.youAsked" : "botAccess.asked", { name: whom })}</span>;
  const ask = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await api<{ asked?: Asked }>(`/api/bots/${bot.id}/access-request`, { method: "POST", body: "{}" });
      setAnswered((answer.asked ?? []).map((person) => person.name));
    } catch (cause) {
      setError(shell ? failureOf(cause, t("teamFiles.error.failed"), () => void ask()).text : cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {error && <span role="alert" className="min-w-0 text-[12px] text-danger">{error}</span>}
      <button type="button" data-ask-to-chat disabled={busy} onClick={() => void ask()}
        className={shell ? HEADER_BUTTON : "shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-60"}>
        {shell ? t("botAccess.askToUse") : owner ? t("botAccess.ask", { name: owner.name }) : t("botAccess.askAdmins")}
      </button>
    </>
  );
}
