import type { ReactNode } from "react";

import { peerLine, peerRequest } from "@/lib/peer-message";
import { otherSpeaker } from "@/lib/own-profile";
import { normalizeState } from "@/lib/mascot";
import type { Bot, Message } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { BotAvatar } from "../Avatar";
import { cn } from "@/lib/cn";
import { PersonFace } from "../TeamOwner";

type Face = Partial<Pick<Bot, "mascotBody" | "mascotFaceColor" | "mascotBodyColor" | "mascotMaterial" | "mascotExpression" | "avatarUrl" | "avatarCrop">> & Pick<Bot, "color">;

/** Whoever says a line in a chat with more than one other: a bot, or a person (`email` where it is known). */
export type Speaker = { key: string; name: string } & ({ bot: Face } | { person: { email?: string; pictureUrl?: string } });

/** The reader's own line, somebody else's, or one that is nobody's words. */
export type Voice = "own" | Speaker | null;

export function botSpeaker(bot: Bot | undefined, from: { botId: string; name: string; color?: string }): Speaker {
  return { key: `bot:${from.botId}`, name: bot?.name ?? from.name, bot: bot ?? { color: (from.color ?? "blue") as Bot["color"] } };
}

export function personSpeaker(name: string, id?: string, person: { email?: string; pictureUrl?: string } = {}): Speaker {
  return { key: `person:${id ?? person.email ?? name}`, name, person };
}

/** Whose words a line of a chat is, for a reader whose own lines carry `viewer`. `bot` is the chat's own bot, where it has one. */
export function voiceOf(message: Message, { viewer, bots, bot }: { viewer: string | null; bots: readonly Bot[]; bot?: { id: string; name: string } }): Voice {
  if (peerLine(message) || (bot && peerRequest(message, bot.id))) return null;
  if (message.role === "user") {
    const name = otherSpeaker(message, viewer);
    return name ? personSpeaker(name, message.sender?.id) : "own";
  }
  const from = message.from ?? (bot && { botId: bot.id, name: bot.name });
  return from ? botSpeaker(bots.find((one) => one.id === from.botId), from) : null;
}

/** Read down a chat, one drawn line at a time: whether each is the first of its speaker's run. `apart` says something
 * stands between it and the line above, such as a day. */
export function runOpener(): (voice: Voice, apart: boolean) => boolean {
  let last: string | null = null;
  return (voice, apart) => {
    const key = voice === null ? null : voice === "own" ? "own" : voice.key;
    const opens = key !== null && key !== "own" && (apart || key !== last);
    last = key;
    return opens;
  };
}

/** Draws a chat's lines in order, each in its speaker's place; a chat that is not `named` draws them as they are. */
export function saidLines(named: boolean): (voice: Voice, apart: boolean, line: ReactNode) => ReactNode {
  const opener = runOpener();
  return (voice, apart, line) => {
    const opens = opener(voice, apart);
    return !named || voice === "own" ? line : <Said who={voice} opens={opens}>{line}</Said>;
  };
}

/** A mascot is drawn inside its box, so its box is larger for it to weigh the same as a round face. */
export function SpeakerFace({ who, size = 28 }: { who: Speaker; size?: number }) {
  const team = useTeamPeople();
  if ("bot" in who) {
    const room = Math.round(size / 14);
    return <span aria-hidden="true" className="flex shrink-0" style={{ margin: -room }}>
      <BotAvatar bot={{ name: who.name, ...who.bot }} size={size + 2 * room} label="" animated={false} motion="none" motionKey={0} state={normalizeState(who.bot.mascotExpression) ?? "happy"} />
    </span>;
  }
  // A line names its writer but not their address, which is what a picture is found by.
  const named = who.person.email ? [] : team?.people.filter((one) => one.name === who.name) ?? [];
  const email = who.person.email ?? (named.length === 1 ? named[0]!.email : who.key);
  return <PersonFace person={{ email, name: who.name, role: "member", pictureUrl: who.person.pictureUrl }} size={size} />;
}

/** Somebody else's line in a chat with more than one other: at the start, clear of their face, which stands with their
 * name over the first line of a run. */
export function Said({ who, opens, className, children }: { who: Speaker | null; opens: boolean; className?: string; children: ReactNode }) {
  return (
    <div data-said={who?.key ?? ""} className={cn("relative flex w-full min-w-0 flex-col gap-5 ps-9 has-[[data-shown=true]]:z-20", opens && "[&>*]:mt-0!", className)}>
      {who && opens && <div className="-mb-4 flex min-w-0">
        <span className="absolute start-0 top-[29px] flex"><SpeakerFace who={who} /></span>
        <span data-said-name="" dir="auto" className="min-w-0 truncate px-3 text-[13px] leading-5 text-ink-tertiary">{who.name}</span>
      </div>}
      {children}
    </div>
  );
}
