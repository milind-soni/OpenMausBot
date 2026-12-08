/** A bot's own cap on threads running at once (1 to 16); absent follows the workspace's number. */
export interface BotThreadFields {
  maxThreads?: number;
}
