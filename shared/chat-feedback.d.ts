export interface FeedbackRequest {
  botId: string;
  threadId: string;
  answerId: string;
  sendId: string;
}

/** Null stays silent. An empty draft asks the person what to repeat. */
export interface FeedbackResponse {
  draft: string | null;
}
