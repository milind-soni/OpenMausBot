import { isPlaceId } from "@/lib/place-chat";
import { requestMessageFile, type MessageAttachmentContext } from "./AttachmentPreview";

type Click = Pick<MouseEvent, "isTrusted" | "button" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey" | "detail"> & { currentTarget: { isConnected: boolean } };

export async function openMediaCopy(event: Click, path: string, message: MessageAttachmentContext): Promise<boolean> {
  const desktop = window.ogb, target = event.currentTarget;
  if (!event.isTrusted || event.button !== 0 || !event.detail || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
    || desktop?.platform !== "darwin" || desktop.remoteClient?.active || !desktop.openMessageMedia || isPlaceId(message.threadId)
    || !/\.(?:png|jpe?g|gif|webp|bmp|avif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|ogg|opus|flac)$/i.test(path)) return false;
  try {
    if (!await desktop.openMessageMedia() || !target.isConnected) return false;
    const response = await requestMessageFile(path, message, AbortSignal.timeout(15000), { mediaLink: true });
    if (response.headers.get("x-openmausbot-media") !== "1") {
      await response.body?.cancel();
      return false;
    }
    const { url } = await response.json() as { url?: unknown };
    const prefix = `/api/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.messageId)}/file?media=`;
    return target.isConnected && typeof url === "string" && url.startsWith(prefix) && /^[\w-]{43}$/.test(url.slice(prefix.length))
      && await desktop.openMessageMedia(url);
  } catch {
    return false;
  }
}
