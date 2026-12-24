import { IMAGE_MODEL_CHOICES } from "../../shared/image-generation";
import type { MediaCard, MediaCardFile } from "../../shared/media-card";
import { t } from "./i18n";

export type { MediaCard, MediaCardFile };
type MediaRow = { id: string; kind: string; media?: MediaCard; attachments?: ReadonlyArray<{ kind: string }> };
export type MediaMessage<M extends MediaRow = MediaRow> = M & { media: MediaCard };

/** `stalled`: still marked making, but nothing is making it any more (the bot was stopped or the app restarted). */
export type MediaPhase = "making" | "done" | "failed" | "stalled";

export function mediaPhase(card: MediaCard, botWorking: boolean): MediaPhase {
  return card.status === "making" && !botWorking ? "stalled" : card.status;
}

export const isClip = (card: MediaCard): boolean => card.tool === "generate_video";

/** A file the bot saved for a bigger production: drawn small, in a strip with its neighbours. */
export const isWorkingFile = (card: MediaCard): boolean => card.savedAs !== undefined;

/** The stored copy a made card draws: a working file's own, or else the message's attachment. */
export function mediaFile(row: MediaMessage): MediaCardFile | null {
  const card = row.media;
  if (card.status !== "done") return null;
  const file = isWorkingFile(card) ? card.attachments?.[0] : row.attachments?.find((attachment) => attachment.kind !== "audio");
  return (file as MediaCardFile | undefined) ?? null;
}

const WIDEST = 2.4, TALLEST = 0.5;

/** Width over height of the card's tile: the made file's own shape once known, the shape asked for until then. */
export function mediaTileRatio(card: MediaCard): number {
  const made = card.status === "done" && card.width && card.height ? card.width / card.height : null;
  const asked = /^(\d+):(\d+)$/.exec(card.aspect ?? "");
  const ratio = made ?? (asked ? Number(asked[1]) / Number(asked[2]) : isClip(card) ? 16 / 9 : 1);
  return Math.min(Math.max(ratio, TALLEST), WIDEST);
}

const MODEL_NAMES = new Map(Object.values(IMAGE_MODEL_CHOICES).flat().map((choice) => [choice.id, choice.name]));

/** "GPT Image 2 · 1536 × 1024", or for a clip "google/veo · 720p · 8 s · $0.40". */
export function mediaMeta(card: Extract<MediaCard, { status: "done" }>): string {
  const usd = card.usd === undefined ? null : `$${card.usd.toFixed(2)}`;
  return [
    MODEL_NAMES.get(card.model) ?? card.model,
    card.width && card.height ? `${card.width} × ${card.height}` : card.resolution,
    card.seconds === undefined ? null : t("media.seconds", { seconds: card.seconds }),
    usd && card.usdEstimated ? t("media.aboutCost", { cost: usd }) : usd,
  ].filter(Boolean).join(" · ");
}

/** A file name for a download, from the prompt's first words. */
export function mediaFileName(card: MediaCard): string {
  const words = card.prompt.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").slice(0, 6).join("-").slice(0, 48);
  return words || (isClip(card) ? "clip" : "image");
}

/** Which rows draw a strip of working files. A run of them, with only the bot's activity lines between, is one strip:
 * its first row maps to the whole run and the rest map to null, so they draw nothing of their own. */
export function workingFileStrips<M extends MediaRow>(rows: readonly M[]): Map<string, MediaMessage<M>[] | null> {
  const strips = new Map<string, MediaMessage<M>[] | null>();
  let run: MediaMessage<M>[] | null = null;
  for (const row of rows) {
    if (row.media && isWorkingFile(row.media)) {
      const file = row as MediaMessage<M>;
      if (run) {
        run.push(file);
        strips.set(row.id, null);
      } else {
        run = [file];
        strips.set(row.id, run);
      }
    } else if (row.kind !== "activity") run = null;
  }
  return strips;
}
