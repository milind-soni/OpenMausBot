import { CARVED_BODIES } from "../../shared/carved-bodies";
import { MASCOT_BODIES } from "../../shared/mascot-bodies";
import type { BotBodyId, FestivalId } from "../../shared/bot-body";
import { isWinkfoldBody, winkfoldAvatar } from "../../shared/winkfold-bodies";
import type { MausColor } from "../../shared/wire";
import { t } from "@/lib/i18n";
import { en, type LocaleKey } from "@/locales";

const BODIES = [...Object.values(MASCOT_BODIES), ...Object.values(CARVED_BODIES)];

const named = (key: string, fallback: string): string => Object.hasOwn(en, key) ? t(key as LocaleKey) : fallback;

// Winkfold's avatars keep the names their catalog gives them.
export const bodyName = (id: BotBodyId): string => isWinkfoldBody(id)
  ? winkfoldAvatar(id).name
  : named(`mascot.body.${id}`, BODIES.find((body) => body.id === id)?.name ?? id);
export const colorName = (color: MausColor): string => named(`mascot.color.${color}`, color);
export const festivalName = (festival: FestivalId): string => named(`botPanel.avatar.${festival}`, festival);
export const expressionName = (state: string): string => named(`mascot.expression.${state}`, state);

// One name per face, shared by both avatar editors.
const FACE_KEY: Partial<Record<string, LocaleKey>> = {
  idle: "botPanel.face.idle",
  happy: "botPanel.face.happy",
  curious: "botPanel.face.curious",
  drowsy: "botPanel.face.drowsy",
  working: "botPanel.face.working",
  thinking: "botPanel.face.thinking",
  listening: "botPanel.face.listening",
  sleeping: "botPanel.face.sleeping",
  suspicious: "botPanel.face.suspicious",
  proud: "botPanel.face.proud",
};

export const faceName = (state: string): string => {
  const key = FACE_KEY[state];
  return key ? t(key) : state;
};

export function silhouetteName(name: string): string {
  const body = BODIES.find((candidate) => candidate.name === name);
  return body ? bodyName(body.id) : name;
}

export const mascotLabel = (silhouette: string): string => t("mascot.label", { name: silhouetteName(silhouette) });
