export interface DirectMessage {
  id: number;
  /** Root message in this same pair. Replies stay visible in the chronological feed too. */
  thread?: number;
  attachment?: { name: string; bytes: number };
  mine: boolean;
  text: string;
  at: number;
}

export interface DirectChat {
  email: string;
  at: number;
  unread: boolean;
  /** The newest message, cut to a line; a server from before it was sent leaves it out. */
  last?: { text: string; mine: boolean };
}

export interface DirectPage {
  rich?: boolean;
  root?: DirectMessage;
  messages: DirectMessage[];
  earlier: boolean;
}
