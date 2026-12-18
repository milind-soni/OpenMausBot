import { readFile } from "node:fs/promises";
import type { SendTurnInput, TurnImageInput } from "../../contracts.ts";
import { REPLAYED_IMAGE_NOTE } from "../../turn-images.ts";

export function withoutReplayImages(turn: SendTurnInput): SendTurnInput {
  const text = turn.text.replaceAll(
    `${REPLAYED_IMAGE_NOTE}\n\n<attached-file `,
    "[An image was attached to this earlier message. Only its file reference is included.]\n\n<attached-file ",
  );
  return { ...turn, text, images: [] };
}

export async function readAcpImageBlocks(images: readonly TurnImageInput[]) {
  return Promise.all(images.map(async (image) => ({
    type: "image" as const,
    data: (await readFile(image.path)).toString("base64"),
    mimeType: image.mime,
  })));
}
