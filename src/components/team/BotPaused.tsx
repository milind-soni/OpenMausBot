import { useState } from "react";

import { holdOf } from "@/lib/bot-pause";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { COMPOSER_LINE, HEADER_BUTTON } from "./look";

const RESUME = { bot: "teamHome.pause.resume", all: "teamHome.pause.resume", department: "pause.resumeDepartment" } as const;

/** In place of the composer while a bot is paused: whoever may resume it can do so here. */
export function BotPaused({ bot }: { bot: Pick<Bot, "id" | "name" | "section"> }) {
  const hold = holdOf(useStoreSelector((state) => state.config), bot);
  const admin = useTeamPeople()?.admin === true;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!hold) return null;
  const resume = () => {
    setBusy(true);
    setProblem(null);
    void hold.resume().catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause))).finally(() => setBusy(false));
  };
  return (
    <div data-bot-paused={hold.by} className={COMPOSER_LINE}>
      <p role={problem ? "alert" : undefined} className="min-w-0 flex-1 py-1">{problem ?? (admin && hold.by === "all" ? t("teamHome.pause.on") : t(admin ? "teamChat.paused" : "teamChat.pausedAsk", { bot: bot.name }))}</p>
      {admin && <button type="button" disabled={busy} onClick={resume} className={HEADER_BUTTON}>{t(RESUME[hold.by])}</button>}
    </div>
  );
}
