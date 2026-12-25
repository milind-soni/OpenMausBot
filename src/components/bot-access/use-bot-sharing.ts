import { useCallback, useEffect, useRef, useState } from "react";

import { changedAccess, type BotAccess, type BotAccessChange, type BotAccessLevel, type GrantedLevel } from "../../../shared/bot-access";
import { botOwner } from "../../../shared/bot-owner";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ownerChanged } from "@/state/team-people";
import { accessOfBot, changeAccess, saveDepartment, saveOwner, withPerson } from "./access";

export interface Sharing {
  access: BotAccess;
  owner: string | null;
  department: string | null;
}

interface Change {
  after: (now: Sharing) => Sharing;
  save: () => Promise<Bot | undefined>;
}

export interface SharingFailure {
  text: string;
  /** Absent when the server refused the change: asking again changes nothing. */
  again?: () => void;
}

const sharingOf = (bot: Bot): Sharing => ({ access: accessOfBot(bot), owner: botOwner(bot), department: (!bot.defaultBot && bot.section?.trim()) || null });
const refused = (cause: unknown) => { const status = (cause as { status?: unknown } | null)?.status; return typeof status === "number" && status >= 400 && status < 500; };

/** A bot's sharing with this person's changes on top while they are saved, one after another. Each names only
 * what it changes, so two quick changes, or a teammate's at the same time, never undo each other. */
export function useBotSharing(bot: Bot, admin: boolean) {
  const dispatch = useStoreDispatch();
  const [pending, setPending] = useState<readonly Change[]>([]);
  const [failure, setFailure] = useState<SharingFailure | null>(null);
  const open = useRef(true);
  const queue = useRef(Promise.resolve());
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const run = useCallback((change: Change) => {
    setFailure(null);
    setPending((before) => [...before, change]);
    queue.current = queue.current.then(async () => {
      try {
        const saved = await change.save();
        if (saved?.id) dispatch({ type: "botPatched", bot: saved });
      } catch (cause) {
        const text = refused(cause) && cause instanceof Error ? cause.message : t("share.failed");
        if (open.current) setFailure({ text, ...(refused(cause) ? {} : { again: () => run(change) }) });
        else dispatch({ type: "error", message: text });
      }
      setPending((before) => before.filter((one) => one !== change));
    });
  }, [dispatch]);

  const share = (change: BotAccessChange) => run({ after: (now) => ({ ...now, access: changedAccess(now.access, change) }), save: () => changeAccess(bot.id, change) });

  return {
    ...pending.reduce((now, change) => change.after(now), sharingOf(bot)),
    failure,
    setPerson: (entry: string, level: GrantedLevel | null) => share({ people: { [entry]: level } }),
    setEveryone: (everyone: BotAccessLevel) => share({ everyone }),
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
