export interface DirectMessage {
  id: number;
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
  messages: DirectMessage[];
  earlier: boolean;
}
