import { branchPath } from "../../../shared/conversation-branch.ts";
import type { OptionCardData } from "../../../shared/wire.ts";
import { serverWords, type HeadlessClient } from "../client.ts";
import type { Frame } from "../follow.ts";
import { redactDeep } from "../output.ts";
import { isNew, type Place } from "./places.ts";

type Rec = Record<string, any>;
interface Page { messages?: Rec[]; hasMore?: boolean; activeLeafId?: string | null }

const PAGE = 60;
const ASK_AGAIN_MS = 4_000;

/** One conversation: its newest messages, the older ones once they are asked for, and every change after that. */
export class Conversation {
  readonly threadId: string;
  readonly room: boolean;
  state: "loading" | "ready" | "failed" = "loading";
  /** Why it could not be read. */
  refusal = "";
  /** The server has older messages. */
  more = false;
  private readonly client: HeadlessClient;
  private messages: Rec[] = [];
  private leaf: string | null = null;
  /** What changed while a page was on its way. */
  private early: Frame[] = [];
  private asking = false;
  private askAgainAt = 0;
  private path: readonly Rec[] | undefined;
  private readonly cards = new Map<string, OptionCardData>();

  constructor(client: HeadlessClient, { threadId, room }: Pick<Place, "threadId" | "room">) {
    this.client = client;
    this.threadId = threadId;
    this.room = room;
    if (isNew({ threadId })) this.state = "ready";
  }

  /** The messages of the branch that is open, oldest first; the same array until one changes. */
  get shown(): readonly Rec[] {
    if (!this.path) {
      const path = this.room ? [] : branchPath(this.messages as Array<Rec & { id: string }>, this.leaf);
      this.path = path.length ? path : [...this.messages];
    }
    return this.path;
  }

  /** A card as the server has it: the one in `shown` has its secrets taken out, and an answer goes back under the exact words. */
  exactCard(messageId: string): OptionCardData | undefined {
    return this.cards.get(messageId);
  }

  private kept(message: Rec): Rec {
    if (message.card?.requestId) this.cards.set(message.id, message.card);
    return redactDeep(message);
  }

  private async page(query: string): Promise<Page> {
    const page = await this.client.json<Page>(`/api/threads/${encodeURIComponent(this.threadId)}/messages?limit=${PAGE}${query}`);
    return { ...page, messages: (page.messages ?? []).map((message) => this.kept(message)) };
  }

  async load(): Promise<void> {
    this.state = "loading";
    this.early = [];
    try {
      const page = await this.page("");
      this.messages = page.messages ?? [];
      this.more = page.hasMore === true;
      this.leaf = page.activeLeafId ?? null;
      this.state = "ready";
      this.settle();
    } catch (error) {
      this.state = "failed";
      this.refusal = serverWords(error instanceof Error ? error.message : String(error));
    }
  }

  /** Puts the page before the first message in front of it; false when there was none to put. */
  async older(now = Date.now()): Promise<boolean> {
    const first = this.messages[0];
    if (!this.more || this.asking || this.state !== "ready" || !first || now < this.askAgainAt) return false;
    this.asking = true;
    try {
      const page = await this.page(`&before=${encodeURIComponent(first.id)}`);
      if (this.messages[0] !== first) return false;
      const known = new Set(this.messages.map((message) => message.id));
      const older = (page.messages ?? []).filter((message) => !known.has(message.id));
      this.messages = [...older, ...this.messages];
      this.more = page.hasMore === true && older.length > 0;
      this.settle();
      return older.length > 0;
    } catch {
      this.askAgainAt = now + ASK_AGAIN_MS;
      return false;
    } finally {
      this.asking = false;
    }
  }

  private settle(): void {
    this.path = undefined;
    const early = this.early;
    this.early = [];
    for (const frame of early) this.note(frame);
  }

  note(frame: Frame): void {
    if (this.state === "loading") {
      this.early.push(frame);
      return;
    }
    if (frame.kind === "thread") this.leaf = frame.activeLeafId;
    else {
      const message = this.kept(frame.message);
      const at = this.messages.findLastIndex((known) => known.id === message.id);
      if (frame.kind === "message.patch") {
        if (at < 0) {
          if (this.asking) this.early.push(frame);
          return;
        }
        this.messages[at] = message;
      } else {
        if (at >= 0) return;
        this.messages.push(message);
        // One that follows an earlier message is a late insert, and what is open stays open.
        if ((message.parentId ?? null) === this.leaf) this.leaf = message.id;
      }
    }
    this.path = undefined;
  }
}
