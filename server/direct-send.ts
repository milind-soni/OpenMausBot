// What a one-to-one send carries into acceptDirectSend (server/index.ts), and the receipt it answers with.
import type { FollowUp } from "../shared/follow-up.ts";
import type { ResolvedSender, SteerQueueReason } from "../shared/wire.ts";
import type { DataContext } from "./data-context.ts";
import type { Message } from "./store.ts";
import type { UsageTrigger } from "./usage-ledger.ts";

/** What came with the person's words for the bot to read, ahead of them in the turn. */
export interface DirectApp {
  context?: string;
  fromApp?: Message["fromApp"];
  pointed?: Message["pointed"];
  /** A page from the person's browser came with what it says: the line is for the bot, never an answer to parked work. */
  attachedPage?: true;
  /** `context` is only the tab the person is on (its address and title): the line still counts as their own words. */
  onlyTab?: true;
}

export interface DirectSendInput {
  botId: string;
  threadId: string;
  text: string;
  sendId?: string;
  replyTo?: Message;
  sender?: ResolvedSender;
  trigger: UsageTrigger;
  via?: "call";
  callId?: string;
  dataContext?: DataContext;
  personPresent: boolean;
  app?: DirectApp;
  /** Sent while the bot works: steer into the running turn, queue after it, or restart it (shared/follow-up.ts). */
  followUp?: FollowUp;
  /** Bot ids the person picked from the @ list. */
  mentions?: string[];
  /** Slugs of the connected apps the person @-tagged: this message uses them first. */
  apps?: string[];
  /** The sender is the team's Owner or an Admin, so a typed stop may end someone else's run. */
  admin?: boolean;
}

export type DirectSendReceipt =
  | { ok: true; threadId: string; message: Message; steered?: true }
  | { ok: true; queued: true; queueId: string; threadId: string; at?: number; reason?: SteerQueueReason; why?: string; blockedBy?: "images" };
