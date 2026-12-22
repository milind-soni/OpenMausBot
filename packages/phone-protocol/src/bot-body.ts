/** Every body a bot can wear: the gradient catalog, the festival bodies, the object avatars and Winkfold's avatars. */

import { z } from "zod";

import { DEFAULT_MASCOT_BODY, MASCOT_BODY_IDS } from "./mascot-bodies.ts";
import { CARVED_BODY_IDS, CHRISTMAS_BODY_IDS, DIWALI_BODY_IDS, HALLOWEEN_BODY_IDS, type CarvedBodyId } from "./carved-bodies.ts";
import { OBJECT_BODY_IDS, type ObjectBodyId } from "./object-bodies.ts";
import { WINKFOLD_BODY_IDS } from "./winkfold-bodies.ts";
import type { MausColor } from "./wire.ts";

export const BOT_BODY_IDS = [...MASCOT_BODY_IDS, ...CARVED_BODY_IDS, ...OBJECT_BODY_IDS, ...WINKFOLD_BODY_IDS] as const;

export type BotBodyId = (typeof BOT_BODY_IDS)[number];

/** The bodies a look picker always offers, in its order: the shapes, then the objects. */
export const EVERYDAY_BODY_IDS = [...MASCOT_BODY_IDS, ...OBJECT_BODY_IDS] as const;

export const botBodySchema = z.enum(BOT_BODY_IDS);

/** Runtime-safe read of an untrusted persisted or streamed body id. */
export function botBodyId(value: unknown): BotBodyId {
  return botBodySchema.safeParse(value).data ?? DEFAULT_MASCOT_BODY;
}

export function isCarvedBody(value: unknown): value is CarvedBodyId {
  return (CARVED_BODY_IDS as readonly unknown[]).includes(value);
}

export function isObjectBody(value: unknown): value is ObjectBodyId {
  return (OBJECT_BODY_IDS as readonly unknown[]).includes(value);
}

export type CostumeColor = Exclude<MausColor, "silver" | "chrome">;

/** A festival skin's own bodies, and the costume each bot colour wears while "Dress my bots up" is on with it. */
const festival = <Id extends CarvedBodyId>(bodies: readonly Id[], costumes: Record<CostumeColor, NoInfer<Id>>) => ({ bodies, costumes });

/** Keyed by the skin id that turns each festival on. */
export const FESTIVALS = {
  halloween: festival(HALLOWEEN_BODY_IDS, {
    orange: "pumpkin",
    purple: "ghost",
    teal: "witch",
    red: "bat",
    blue: "cat",
    cyan: "skull",
    green: "monster",
    yellow: "mummy",
    coral: "vampire",
    pink: "spider",
  }),
  diwali: festival(DIWALI_BODY_IDS, {
    orange: "laddu",
    purple: "chakri",
    teal: "karanji",
    red: "rocket",
    blue: "bomb",
    cyan: "chakli",
    green: "anaar",
    yellow: "katli",
    coral: "jalebi",
    pink: "sparkler",
  }),
  christmas: festival(CHRISTMAS_BODY_IDS, {
    orange: "reindeer",
    purple: "bauble",
    teal: "elf",
    red: "santa",
    blue: "stocking",
    cyan: "snowman",
    green: "tree",
    yellow: "bell",
    coral: "gingerbread",
    pink: "present",
  }),
};

export type FestivalId = keyof typeof FESTIVALS;

export const FESTIVAL_IDS = Object.keys(FESTIVALS) as FestivalId[];

export function isFestival(value: unknown): value is FestivalId {
  return typeof value === "string" && Object.hasOwn(FESTIVALS, value);
}

/** Skins that dress the bots for a festival other than their own id: Christmas Day is Christmas's light skin. */
const FESTIVAL_SKINS: Record<string, FestivalId> = { "christmas-day": "christmas" };

/** The festival a skin dresses the bots for, or null for an everyday skin. */
export function festivalOf(skin: unknown): FestivalId | null {
  if (isFestival(skin)) return skin;
  return typeof skin === "string" && Object.hasOwn(FESTIVAL_SKINS, skin) ? FESTIVAL_SKINS[skin]! : null;
}
