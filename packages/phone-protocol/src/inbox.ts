import type { ConnectorCardData } from "./connector-card.ts";
import type { InboxSaidReason } from "./inbox-reason.ts";
import type { OptionCardData, SecretRequestCardData, SignInRequestCardData } from "./wire.ts";

/** On a Team Cloud, a line in a person's inbox: their own conversation with their own Chief of Staff (their own MausBot
 * when they crowned none), where everything addressed to them arrives. It says who it is from and where it came from,
 * so clients can label it and open that conversation. Replying to the line answers it: the answer goes back where it
 * came from. */
export interface InboxItem {
  /** "message": a teammate's or a bot's message, or an @mention; "ask": a question or approval card, copied here
   * and answered here as there; "result": a routine's report; "notice": a failure or a sign-in it needs. */
  kind: "message" | "ask" | "result" | "notice";
  /** Who it is from: a teammate (their address) or a bot (its id). */
  from: { name: string; email?: string; botId?: string };
  /** The bot that passed a teammate's message on. */
  via?: { botId: string; name: string };
  /** The conversation it came from, when the person may open it. */
  origin?: { botId: string; threadId: string; title: string; groupId?: string; messageId?: string };
  /** It waits on the person's answer. */
  replies?: true;
  /** The sender's assistant wrote it for them, from what they share with the team. */
  assistant?: true;
  /** How it was answered: the person's own words, or their assistant's, which answers facts only. */
  answers?: Array<{ by: "person" | "assistant"; text: string; at: number }>;
  /** Why it is here, when the line itself can't tell: a mention, a reply to the person, a share, or a bot's question. */
  reason?: InboxSaidReason;
  /** It only tells the person that a piece of work is theirs, which the team's list of work says too. */
  work?: true;
}

/** A task's fields on a team's server when it is a person's inbox, sent to that person alone. */
export interface InboxTask {
  /** This person's inbox, the conversation with their Chief where everything for them arrives. */
  inbox?: true;
  /** The asks waiting on them there (questions, approvals, work handed on), each open where it was asked; absent when
   * none. */
  openAsks?: number;
  /** When what the inbox lists last changed; a client that shows the list reads it again when this moves. */
  inboxChangedAt?: number;
}

/** Where a line of the inbox is listed: "needs-you" while it waits on the person (an ask whose card is open where it was
 * asked), "info" for news until they answer it or mark it done, "done" once it is settled or marked done. */
export type InboxTab = "needs-you" | "info" | "done";

/** One line of a person's inbox as their inbox lists it, newest first. `kind` names its source; a new source adds a kind
 * of its own with what its row needs. */
export interface InboxRow {
  /** The line's id in the inbox conversation. */
  id: string;
  kind: InboxItem["kind"];
  tab: InboxTab;
  from: InboxItem["from"];
  via?: InboxItem["via"];
  /** The bot that handed this work to the bot it is from. */
  workingFor?: { botId: string; name: string };
  /** On someone's Cloud: a guest's conversation asks this, not its owner's; `name` is empty when it isn't known. */
  askedBy?: { name: string };
  origin?: InboxItem["origin"];
  text: string;
  at: number;
  unread: boolean;
  replies?: true;
  answers?: InboxItem["answers"];
  reason?: InboxItem["reason"];
  /** A reply to it is posted in this room thread (its title), as the person's own line there. */
  replyIn?: string;
  /** It came from a room thread the person cannot post in: a reply reaches only whoever sent it. */
  replyPrivate?: true;
  /** An ask's card as the inbox holds it: answering it answers the card where it was asked. */
  card?: OptionCardData;
  /** A password the bot asked for, answered with the chat's own card for it. */
  secret?: SecretRequestCardData;
  /** A sign-in the bot asked the person to do, answered with the chat's own card for it. */
  signIn?: SignInRequestCardData;
  /** An app the bot asked the person to connect, answered with the chat's own card for it. */
  connector?: ConnectorCardData;
}

/** A person's inbox: where its lines live (none yet before the first arrives), and the line the inbox's card in that
 * conversation sits under (the newest that needed them, else the newest). Off a team `botId` and `threadId` are null: its
 * lines stay in the conversations they came from, each answered through its `origin`. */
export interface InboxView {
  botId: string | null;
  threadId: string | null;
  rows: InboxRow[];
  anchor: string | null;
}
