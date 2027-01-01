/** A card on a bot's new-chat screen, as its owner wrote it: plain text, not a locale key. A click puts `start` in
 * the message box, for the person to finish and send. */
export type BotStarter = { title: string; hint?: string; start: string };
