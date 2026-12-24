/** A model one of the person's connected keys can make with now (GET /api/media/models). */
export interface MediaModelChoice {
  /** An image provider ("openai", "gemini", "openrouter", "xai", "modelgo") or a video provider. */
  provider: string;
  /** "OpenAI" */
  providerName: string;
  model: string;
  label: string;
}

/** A video model with the clip a send makes by default: a landscape one of its shortest length from 5 s, at 720p or the
 * nearest size, and what that costs in dollars. */
export interface ClipModelChoice extends MediaModelChoice {
  seconds: number;
  usd: number;
}

export interface MediaModels {
  images: MediaModelChoice[];
  videos: ClipModelChoice[];
}
