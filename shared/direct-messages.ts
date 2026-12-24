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
}

export interface DirectPage {
  messages: DirectMessage[];
  earlier: boolean;
}
