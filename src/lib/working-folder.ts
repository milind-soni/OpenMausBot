import { useCallback, useState } from "react";

import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { isPlaceId } from "../../shared/place-ids";
import { canOpenHostFolder, openFolderBridge, openHostFolder, type OpenHostFolderResult } from "./open-host-folder";

type WithFolder = Pick<Bot, "id" | "cwd"> & { cwd: string };

/** Whether the desktop app on this computer can open the bot's working folder: a bot of this computer with a folder of its own. */
export function canOpenWorkingFolder(bot: Pick<Bot, "id" | "cwd"> | undefined, open = openFolderBridge()): bot is WithFolder {
  return bot !== undefined && !isPlaceId(bot.id) && typeof bot.cwd === "string" && canOpenHostFolder(bot.cwd, open);
}

export async function openWorkingFolder(bot: Pick<Bot, "id" | "cwd"> | undefined, open = openFolderBridge()): Promise<OpenHostFolderResult> {
  return canOpenWorkingFolder(bot, open) ? openHostFolder(bot.cwd, open) : "unavailable";
}

/** Empty when it opened; otherwise what to tell the person. */
export function openWorkingFolderProblem(result: OpenHostFolderResult): string {
  if (result === "missing") return t("botAccess.folder.gone");
  if (result !== "opened") return t("botAccess.folder.notOpened");
  return "";
}

/** `shown`: whether to offer opening the bot's working folder here. `problem` says why the last open failed, for as long as the bot keeps that folder. */
export function useOpenWorkingFolder(bot: Pick<Bot, "id" | "cwd"> | undefined) {
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState<{ folder: string; text: string } | null>(null);
  const open = useCallback(async (): Promise<OpenHostFolderResult> => {
    setOpening(true);
    try {
      const result = await openWorkingFolder(bot);
      setFailed(result === "opened" ? null : { folder: bot?.cwd ?? "", text: openWorkingFolderProblem(result) });
      return result;
    } finally {
      setOpening(false);
    }
  }, [bot]);
  return { shown: canOpenWorkingFolder(bot), opening, problem: failed && failed.folder === bot?.cwd ? failed.text : "", open };
}
