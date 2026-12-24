import { appendNative } from "../native.ts";
import { commitPromptSplitReceipt, removePromptSplitReceipt, type PendingPromptSplitReceipt } from "../prompt-split.ts";

export interface PostTurnSplitReceiptParams {
  driverKind: string;
  threadId: string;
  source: string;
  failure: string | undefined;
  pendingSplitReceipt: PendingPromptSplitReceipt | null;
  continuationSplitKey: string | null;
  usage: NonNullable<Parameters<typeof commitPromptSplitReceipt>[2]> & { compacted: boolean };
}

// session/prompt resolving is the acceptance boundary: a rejected or reported-failed prompt leaves no receipt.
// Receipt I/O errors are logged instead of failing the already-completed turn.
export function persistPromptSplitReceipt({
  driverKind,
  threadId,
  source,
  failure,
  pendingSplitReceipt,
  continuationSplitKey,
  usage,
}: PostTurnSplitReceiptParams): void {
  if (failure) return;
  try {
    if (pendingSplitReceipt && usage.compacted) removePromptSplitReceipt(driverKind, pendingSplitReceipt.key);
    else if (pendingSplitReceipt) commitPromptSplitReceipt(driverKind, pendingSplitReceipt, usage);
    if (continuationSplitKey && usage.compacted) removePromptSplitReceipt(driverKind, continuationSplitKey);
  } catch (error) {
    appendNative(threadId, {
      dir: "out",
      source,
      msg: { promptSplitReceiptError: { message: error instanceof Error ? error.message : String(error) } },
    });
  }
}

// Usage-log read errors after the prompt finishes are logged so the completed reply still settles.
export async function readPromptTokens<TFinal, TResult = null>(
  promptTokens: ((final: TFinal) => TResult) | null | undefined,
  final: TFinal,
  threadId: string,
  source: string,
): Promise<Awaited<TResult> | null> {
  if (!promptTokens) return null;
  try {
    return await promptTokens(final);
  } catch (error) {
    appendNative(threadId, {
      dir: "out",
      source,
      msg: { promptTokensError: { message: error instanceof Error ? error.message : String(error) } },
    });
    return null;
  }
}
