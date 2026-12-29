import { useMemo } from "react";
import { appMentionChoices, type AppMention } from "@/lib/app-mentions";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { NO_APP_ACCESS, useBotApps } from "./bot-settings/useBotApps";

/** The @ list's rows for the connected apps `bot` may use in its own chat (`here`), loaded once the draft holds an @.
 * A bot's or teammate's name stays theirs. */
export function useMentionApps(
  bot: Bot | undefined,
  here: boolean,
  text: string,
  bots: readonly { name: string }[],
  people: readonly { name: string }[],
): Array<{ id: string; name: string; app: AppMention }> {
  const { apps } = useBotApps(bot ?? NO_APP_ACCESS, here && text.includes("@"));
  const reach = useStoreSelector((state) => state.instances.find((instance) => instance.instanceId === bot?.modelSelection.instanceId)?.capabilities);
  return useMemo(() => (here ? appMentionChoices(apps, reach, [...bots, ...people]) : []), [here, apps, reach, bots, people]);
}
