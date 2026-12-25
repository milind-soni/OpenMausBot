import { useCallback, useEffect, useRef, useState } from "react";

import type { BotAccess, BotAccessLevel, GrantedLevel } from "../../../shared/bot-access";
import { botOwner } from "../../../shared/bot-owner";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ownerChanged } from "@/state/team-people";
import { accessOfBot, saveAccess, saveDepartment, saveOwner, withPerson } from "./access";

export interface Sharing {
  access: BotAccess;
  owner: string | null;
  department: string | null;
}

interface Change {
  /** The sharing as it will be once this is saved. */
  after: (now: Sharing) => Sharing;
  save: (now: Sharing) => Promise<Bot | undefined>;
}

export interface SharingFailure {
  text: string;
  /** Absent when the server refused the change: asking again changes nothing. */
  again?: () => void;
}

const sharingOf = (bot: Bot): Sharing => ({ access: accessOfBot(bot), owner: botOwner(bot), department: (!bot.defaultBot && bot.section?.trim()) || null });
const refused = (cause: unknown) => { const status = (cause as { status?: unknown } | null)?.status; return typeof status === "number" && status >= 400 && status < 500; };

/** A bot's sharing with this person's changes on top while they are saved, one after another. Each is applied to what
 * the server last said, so two quick changes, or a teammate's at the same time, never undo each other. */
export function useBotSharing(bot: Bot, admin: boolean) {
  const dispatch = useStoreDispatch();
  const [pending, setPending] = useState<readonly Change[]>([]);
  const [failure, setFailure] = useState<SharingFailure | null>(null);
  const latest = useRef(sharingOf(bot));
  const open = useRef(true);
  const queue = useRef(Promise.resolve());
  useEffect(() => { latest.current = sharingOf(bot); }, [bot]);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const run = useCallback((change: Change) => {
    setFailure(null);
    setPending((before) => [...before, change]);
    queue.current = queue.current.then(async () => {
      try {
        const saved = await change.save(latest.current);
        if (saved?.id) {
          latest.current = sharingOf(saved);
          dispatch({ type: "botPatched", bot: saved });
        }
      } catch (cause) {
        const text = refused(cause) && cause instanceof Error ? cause.message : t("share.failed");
        if (open.current) setFailure({ text, ...(refused(cause) ? {} : { again: () => run(change) }) });
        else dispatch({ type: "error", message: text });
      }
      setPending((before) => before.filter((one) => one !== change));
    });
  }, [dispatch]);

  const changeAccess = (after: (access: BotAccess) => BotAccess) =>
    run({ after: (now) => ({ ...now, access: after(now.access) }), save: (now) => saveAccess(bot.id, after(now.access)) });

  return {
    ...pending.reduce((now, change) => change.after(now), sharingOf(bot)),
    failure,
    setPerson: (entry: string, level: GrantedLevel | null) => changeAccess((access) => withPerson(access, entry, level)),
    setEveryone: (everyone: BotAccessLevel) => changeAccess((access) => ({ ...access, everyone })),
    setDepartment: (section: string, inside: boolean) => run({
      after: (now) => ({ ...now, department: inside ? section : null }),
      save: async () => (await saveDepartment(bot.id, section, inside, admin)).bots.find((one) => one.id === bot.id),
    }),
    /** Whoever had the bot keeps "Can edit", as the server leaves it. */
    setOwner: (email: string) => run({
      after: (now) => ({ ...now, owner: email, access: withPerson(now.owner && now.owner !== email ? withPerson(now.access, now.owner, "edit") : now.access, email, null) }),
      save: async () => { const saved = await saveOwner(bot.id, email); ownerChanged(); return saved; },
    }),
  };
}
