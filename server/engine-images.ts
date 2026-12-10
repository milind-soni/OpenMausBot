// Pictures an engine makes with its own tool under the person's sign-in (Codex's image_gen on its ChatGPT login, Grok's
// image_gen on grok.com): what the bot is told, when the tool is off, and whether a picture it made lands in the reply.
// They are held to the same limits as generate_image: only for a person's own message, the images per reply, and on a
// MausBot Cloud the daily cap.
import { IMAGE_MAX_PER_TURN_DEFAULT } from "../shared/image-generation.ts";
import { allowsTool } from "../shared/tool-scope.ts";
import type { ToolScope } from "../shared/tool-scope.ts";
import { engineImageTool, type EngineImageFacts, type EngineImageTool } from "../shared/engine-images.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import type { ImageDailyCap } from "./image-daily-cap.ts";

const PAID_BY: Record<EngineImageTool["engine"], string> = { codex: "it is counted against the person's ChatGPT plan", grok: "it works only if the person's Grok account has SuperGrok" };

/** The engine's own picture tool for this bot's turns, or null: the sign-in has none, the model runs on another provider,
 * the tool selection leaves it out, or the person turned pictures off for this bot. */
export function botEngineImageTool(
  facts: EngineImageFacts,
  bot: { model?: string | null; toolScope?: ToolScope; toolsOff?: readonly string[] },
): EngineImageTool | null {
  const tool = engineImageTool(facts);
  if (!tool || bot.toolsOff?.includes("images")) return null;
  if (tool.engine === "codex" && bot.model && decodeCodexSelection(bot.model).modelProvider !== OFFICIAL_CODEX_PROVIDER) return null;
  const tools = tool.tools.filter((name) => allowsTool(bot.toolScope, { kind: "native", name }));
  return tools.length ? { ...tool, tools } : null;
}

/** The system prompt part about pictures. Empty when the bot has only generate_image or nothing at all. */
export function engineImagesPrompt({ appTools, engine }: { appTools: boolean; engine: EngineImageTool | null }): string {
  if (!engine) return "";
  const names = engine.tools.join(" or ");
  if (appTools) {
    return ` For pictures use generate_image, the picture provider the person chose. Use your own ${names} tool only when the person asks for it.`;
  }
  const video = engine.engine === "grok"
    ? " A video you make is saved in your engine's own folder: copy it into your working folder and send it with attach_file."
    : "";
  return ` To make a picture, use your own ${names} tool: ${PAID_BY[engine.engine]}, it needs no image key, and the picture is attached to your reply. Never ask the person for an image key. The tool is off in turns no person started.${video}`;
}

export const ENGINE_IMAGE_DROPPED = {
  notPerson: "image not attached: images are made only for a person's own message",
  perReply: (limit: number) => `image not attached: this reply already has ${limit} ${limit === 1 ? "image" : "images"}, the most allowed per reply`,
  daily: (cap: number) => `image not attached: bots made ${cap} images today, the most allowed in one day`,
} as const;

export class EngineImageRefused extends Error {}

export interface EngineImagesDeps {
  /** Today's image count, on a MausBot Cloud only; a person's own computer or server has no daily cap. */
  daily?: ImageDailyCap;
  /** The person's "Images per reply", when set. */
  maxPerTurn: () => number | undefined;
  /** Whether a person's own message started the turn running on this thread, for a turn dispatched before this host knew of it. */
  personTurn: (threadId: string) => boolean;
  /** generate_image has a picture provider to use. */
  appReady: () => boolean;
  facts: (instance: { instanceId: string; driverKind: string }) => EngineImageFacts;
}

type PromptBot = { model?: string | null; toolScope?: ToolScope; toolsOff?: readonly string[] };

export function createEngineImages(deps: EngineImagesDeps) {
  const person = new Map<string, boolean>();
  return {
    /** The "Pictures" system prompt part for a bot on `instance`; `agentsTools` is whether its turn mounts generate_image's server. */
    part(instance: { instanceId: string; driverKind: string } | null | undefined, bot: PromptBot, agentsTools: boolean): { id: string; label: string; text: string } {
      const engine = instance ? botEngineImageTool(deps.facts(instance), bot) : null;
      const appTools = agentsTools && deps.appReady() && !bot.toolsOff?.includes("images");
      return { id: "images", label: "Pictures", text: engineImagesPrompt({ appTools, engine }) };
    },
    /** Spread into a turn's input: the engine's own picture tools are off unless a person started it, the bot keeps
     * pictures on, and on a MausBot Cloud today's cap has room. */
    turn(threadId: string, personTurn: boolean, toolsOff?: readonly string[]): { noEngineImages?: true } {
      person.set(threadId, personTurn);
      return personTurn && !toolsOff?.includes("images") && !deps.daily?.full() ? {} : { noEngineImages: true };
    },
    /** Throws EngineImageRefused when a picture the engine made may not land in the reply; `inReply` is the pictures the
     * reply already has. A refused picture was made already, so it is dropped with the line saying why. */
    land(threadId: string, inReply: number): void {
      if (!(person.get(threadId) ?? deps.personTurn(threadId))) throw new EngineImageRefused(ENGINE_IMAGE_DROPPED.notPerson);
      const limit = deps.maxPerTurn() ?? IMAGE_MAX_PER_TURN_DEFAULT;
      if (inReply >= limit) throw new EngineImageRefused(ENGINE_IMAGE_DROPPED.perReply(limit));
      if (!deps.daily) return;
      if (!deps.daily.reserve()) throw new EngineImageRefused(ENGINE_IMAGE_DROPPED.daily(deps.daily.cap));
      deps.daily.settle(true);
    },
  };
}
