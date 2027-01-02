import { BOT_BODY_IDS, EVERYDAY_BODY_IDS, botBodySchema, type BotBodyId } from "../shared/bot-body.ts";
import { engineBody } from "../shared/object-bodies.ts";
import { isWinkfoldBody, winkfoldAvatar } from "../shared/winkfold-bodies.ts";

const PICKABLE_EXPRESSIONS = [
  "idle", "happy", "curious", "drowsy", "working", "thinking", "listening", "sleeping", "suspicious", "proud",
] as const;
const LEGACY_EXPRESSIONS: Record<string, (typeof PICKABLE_EXPRESSIONS)[number]> = {
  deadpan: "idle", friendly: "happy", focused: "working", sleepy: "drowsy",
};
const PICKABLE = new Set<string>(PICKABLE_EXPRESSIONS);

function bodyName(id: BotBodyId): string | undefined {
  if (isWinkfoldBody(id)) return winkfoldAvatar(id).name;
  return engineBody(id)?.name;
}

export function teamSetupMascotBody(value: string): BotBodyId {
  const trimmed = value.trim();
  const exact = botBodySchema.safeParse(trimmed).data;
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const named = [...EVERYDAY_BODY_IDS, ...BOT_BODY_IDS].find((id) => bodyName(id)?.toLowerCase() === lower);
  if (named) return named;
  const lowered = botBodySchema.safeParse(lower).data;
  if (lowered) return lowered;
  const objectId = botBodySchema.safeParse(`obj-${lower}`).data;
  if (objectId) return objectId;
  throw new Error("mascotBody must be a built-in body id or name, for example obj-ghost or Ghost");
}

export function teamSetupMascotExpression(value: string): string {
  const lower = value.trim().toLowerCase();
  if (PICKABLE.has(lower)) return lower;
  if (Object.hasOwn(LEGACY_EXPRESSIONS, lower)) return LEGACY_EXPRESSIONS[lower]!;
  throw new Error(`mascotExpression must be ${PICKABLE_EXPRESSIONS.slice(0, -1).join(", ")}, or ${PICKABLE_EXPRESSIONS.at(-1)}`);
}
