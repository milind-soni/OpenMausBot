export const SUGGESTION_LEVELS = ["off", "fewer", "normal", "more"] as const;
export type SuggestionLevel = (typeof SUGGESTION_LEVELS)[number];

export function suggestionLevel(features: { suggestions?: SuggestionLevel } | undefined): SuggestionLevel {
  return features?.suggestions ?? "off";
}
