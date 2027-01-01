// A message a person sends while their bot works: steer it into the running turn, queue it for after that turn, or
// restart the turn with it. The composer resolves the choice; the server's direct-busy admission applies it.

export const FOLLOW_UPS = ["steer", "queue", "restart"] as const;
export type FollowUp = (typeof FOLLOW_UPS)[number];
/** What Enter does while a turn runs (the person's setting); Ctrl/⌘+Enter does the other one. */
export type FollowUpDefault = Exclude<FollowUp, "restart">;

export const DEFAULT_FOLLOW_UP: FollowUpDefault = "steer";

/** undefined when absent, null when present but not a follow-up. */
export function parseFollowUp(value: unknown): FollowUp | null | undefined {
  if (value === undefined || value === null) return undefined;
  return FOLLOW_UPS.find((followUp) => followUp === value) ?? null;
}

/** null: nothing is running, so it is an ordinary send. Steering is the default even when the engine cannot take the
 * words mid-turn: the server then carries them into the continuation as a modification of the task in progress. */
export function resolveFollowUp(input: {
  running: boolean;
  /** Ctrl/⌘ held with the send key, or with the click. */
  alternate: boolean;
  preferred?: FollowUpDefault;
  canSteer: boolean;
}): FollowUp | null {
  if (!input.running) return null;
  const preferred = input.preferred ?? DEFAULT_FOLLOW_UP;
  if (input.alternate) return preferred === "queue" ? "steer" : "queue";
  return preferred;
}

/** The send menu while a turn runs: what Enter does first, then the other one, then restart. */
export function followUpChoices(preferred: FollowUpDefault, _canSteer: boolean): FollowUp[] {
  const first = resolveFollowUp({ running: true, alternate: false, preferred, canSteer: true })!;
  const other = resolveFollowUp({ running: true, alternate: true, preferred, canSteer: true })!;
  return [...new Set<FollowUp>([first, other, "restart"])];
}
