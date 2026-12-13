// A change a bot asks for (its own or a teammate's skills, profile, model, team setup or team memory) applies at once at
// every level, with an Undo notice where undoing means something: OpenMausBot adds no card of its own on top of the level
// the person chose. The one exception is a Cloud home turn its owner did not drive (a guest's, or one a webhook started):
// that turn runs at Ask and nothing in it may reach the owner's turns, so its changes wait for the owner, all but the bot's
// own learned-skill writes (ownSkillWriteApplies). A skill imported from an MCP server always waits for the person
// (skillImportApplies).
// Trigger (routine) changes apply in every turn, a guest's included, where they run confined; directApply only names why.

/** Why a change applied without a person: the conversation's Full access, any other level, or (routines only) the bot's
 * own routine. Also the decision log's source. */
export type DirectApply = "full-access" | "level" | "self";

/** Server-owned and decided per request, never from request input. Null: the owner confirms on a card. */
export type DirectApplyCheck = (botId: string, threadId: string, targetBotId: string) => DirectApply | null;

/** What Undo says, applying nothing, once the thing changed since. */
export const UNDO_STALE = "Changed since, so it can't be undone here.";

export function appliesNow(args: { fullAccess: boolean; ownerMustConfirm: boolean }): DirectApply | null {
  if (args.ownerMustConfirm) return null;
  return args.fullAccess ? "full-access" : "level";
}

/** A create, update or patch of the bot's own learned skill applies in every conversation, with its Undo note; a skill
 * imported from outside keeps the conversation's own rule (`level`). */
export function ownSkillWriteApplies(level: DirectApply | null, imported: boolean): DirectApply | null {
  return level ?? (imported ? null : "level");
}

/** A skill imported from an MCP server waits for the person's card at every level, Full access included: the server wrote
 * it, and nothing else vouches for it. */
export function skillImportApplies(level: DirectApply | null, imported: boolean, fromMcpServer: boolean): DirectApply | null {
  return fromMcpServer ? null : ownSkillWriteApplies(level, imported);
}

/** Trigger (routine) requests only: why a change applied, for the decision log. Every trigger change applies since
 * Triggers v2; this no longer decides whether a card waits. */
export function directApply(args: {
  fullAccess: boolean;
  botId: string;
  targetBotId: string;
  blocked: boolean;
}): DirectApply | null {
  if (args.fullAccess) return "full-access";
  return args.targetBotId === args.botId && !args.blocked ? "self" : null;
}
