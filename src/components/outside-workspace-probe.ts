import { useEffect, useState } from "react";
import { REVEALABLE_PATH, revealBridge } from "@/lib/reveal-host-path";
import { requestMessageFile, type MessageAttachmentContext } from "./AttachmentPreview";

/** outside: true when the route refuses a copy into this chat's folder, false when it would stream, null when the probe failed for another reason.
 * canOpenOutside: the route would still hand over this one file on an explicit request. */
export interface MessageFileOutsideAccess {
  outside: boolean | null;
  canOpenOutside: boolean;
}

const UNKNOWN: MessageFileOutsideAccess = { outside: null, canOpenOutside: false };
const INSIDE: MessageFileOutsideAccess = { outside: false, canOpenOutside: false };

export async function messageFileOutsideWorkspace(
  filePath: string,
  message: MessageAttachmentContext,
  signal: AbortSignal,
): Promise<MessageFileOutsideAccess> {
  try {
    const response = await requestMessageFile(filePath, message, signal);
    await response.body?.cancel();
    return INSIDE;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "outside_workspace") return UNKNOWN;
    return { outside: true, canOpenOutside: (error as { canOpenOutside?: unknown }).canOpenOutside === true };
  }
}

export function useMessageFileOutsideWorkspace(filePath: string, message?: MessageAttachmentContext): MessageFileOutsideAccess {
  const [access, setAccess] = useState<MessageFileOutsideAccess>(UNKNOWN);
  useEffect(() => {
    const reveal = revealBridge();
    if (!message || !reveal || !REVEALABLE_PATH.test(filePath)) {
      setAccess(UNKNOWN);
      return;
    }
    const controller = new AbortController();
    setAccess(UNKNOWN);
    void messageFileOutsideWorkspace(filePath, message, controller.signal).then((value) => {
      if (!controller.signal.aborted) setAccess(value.outside === null ? INSIDE : value);
    });
    return () => controller.abort();
  }, [filePath, message?.messageId, message?.threadId]);
  return access;
}
