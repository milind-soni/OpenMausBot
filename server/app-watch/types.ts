export type MailApp = "gmail" | "outlook";

export interface SentMail {
  app: MailApp;
  account?: string;
  conversationId?: string;
  messageId?: string;
  to: string[];
  subject: string;
}
