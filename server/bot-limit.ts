/** What a workspace at its bot limit answers: the limit, and what the person can do about it. */
export const botLimitRefusal = (max: number): string =>
  `This workspace already has ${max} bots, the most one workspace holds (bots in the archive count too). ` +
  "To add another, delete a bot you no longer need, or create the new bots in another workspace.";

/** The most bots one workspace holds, unless a self-hosted owner raises it. The ceiling keeps a typo from
 * inviting unbounded resource use while still letting a large team keep its bots in one workspace. */
export const DEFAULT_MAX_WORKSPACE_BOTS = 100;
export const MAX_WORKSPACE_BOTS_CEILING = 10_000;
export function maxWorkspaceBots(env: NodeJS.ProcessEnv = process.env): number {
  const asked = Number(env.OMB_MAX_WORKSPACE_BOTS);
  if (!Number.isInteger(asked) || asked < 1) return DEFAULT_MAX_WORKSPACE_BOTS;
  return Math.min(asked, MAX_WORKSPACE_BOTS_CEILING);
}
