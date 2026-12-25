import { useState } from "react";

import { t } from "@/lib/i18n";
import type { NewBotAnswer } from "@/lib/new-bot";
import { Sheet } from "./Sheet";
import { FIELD, FIELD_LABEL } from "./look";

/** Create a bot: its face, its name, and whether it is one person's or the team's. */
export function CreateBotDialog({ onAnswer }: { department: string | undefined; onAnswer: (answer: NewBotAnswer | null) => void }) {
  const [name, setName] = useState("");
  return (
    <Sheet title={t("newBot.kind.title")} onClose={() => onAnswer(null)} data={{ "data-create-bot": "" }}
      action={{ label: t("newBot.create"), disabled: !name.trim(), onPress: () => onAnswer({ name: name.trim(), audience: "me" }) }}>
      <label className={FIELD_LABEL}>{t("botSettings.simple.name")}<input value={name} onChange={(event) => setName(event.target.value)} className={FIELD} /></label>
    </Sheet>
  );
}
