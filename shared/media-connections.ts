/** The provider accounts a person connects once with an API key; every picture, clip and voice feature of that provider uses it. */
export const MEDIA_CONNECTIONS = ["openai", "gemini", "openrouter", "xai", "modelgo"] as const;
export type MediaConnection = (typeof MEDIA_CONNECTIONS)[number];
