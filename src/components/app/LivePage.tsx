// A bot's page shown outside its chat row (pinned, or in the side panel): fetched from the server, framed as the chat
// frames it, and fetched again when the bot replaces it.
import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import type { PinnedChatPage } from "@/lib/web-panels";
import { useAppPagePatch } from "@/state/held-tails";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import type { AppDocument } from "../../../shared/app";
import { AppDocumentError, fetchAppDocument } from "./app-api";
import { AppPlaceholder } from "./AppChrome";
import { AppFrame, type AppFrameHandle } from "./AppFrame";

type PageLoad = { doc: AppDocument } | { failure: string };

/** The page's current version when its chat is loaded in the app ("" when it isn't): a bot replacing the page, or a
 * live folder it watches changing, updates this, and the view fetches the new page, as the chat does. */
function storedPageVersion(bots: readonly Bot[] | undefined, page: PinnedChatPage): string {
  const bot = bots?.find((candidate) => candidate.id === page.botId);
  if (!bot || bot.threadId !== page.threadId) return "";
  const app = bot.messages.find((message) => message.id === page.messageId)?.app;
  return app ? `${app.doc}:${app.rev ?? 0}` : "";
}

export function LivePage({ page, title, reloads, onClose, onShown }: { page: PinnedChatPage; title: string; reloads: number; onClose(): void; onShown?(rev: number): void }) {
  // Only a new stored version means the page changed: while its chat is not loaded (switching threads) it stays put.
  const loaded = useStoreSelector((s) => storedPageVersion(s.bots, page));
  const patched = useAppPagePatch(page.threadId, page.messageId);
  const stored = loaded || patched;
  const [version, setVersion] = useState(stored);
  if (stored && stored !== version) setVersion(stored);
  const [load, setLoad] = useState<PageLoad | null>(null);
  const handle = useRef<AppFrameHandle | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // The page being replaced stays up until the next one is here.
    setLoad((last) => (last && "doc" in last && last.doc.messageId === page.messageId ? last : null));
    fetchAppDocument(page.threadId, page.messageId, controller.signal).then(
      (doc) => { if (!controller.signal.aborted) setLoad({ doc }); },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setLoad({ failure: error instanceof AppDocumentError && !error.failure.offline ? error.failure.error : t("app.strip.offline") });
      },
    );
    return () => controller.abort();
  }, [page.threadId, page.messageId, reloads, version]);

  const rev = load && "doc" in load ? load.doc.rev : null;
  useEffect(() => { if (rev !== null) onShown?.(rev); }, [rev, onShown]);

  if (!load) return <div className="flex min-h-0 flex-1 items-center justify-center"><AppPlaceholder height={120} loading /></div>;
  if ("failure" in load) {
    return (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-[14px] font-medium text-ink">{t("webPanels.page.pageGone")}</p>
        <p className="max-w-sm text-[13px] text-ink-secondary">{load.failure}</p>
      </div>
    );
  }
  return (
    <div className="relative min-h-0 flex-1">
      <AppFrame doc={load.doc} botId={page.botId} threadId={page.threadId} title={title} height={600} handle={handle}
        onHeight={() => {}} onProblem={() => {}} onTeardownRequested={onClose} fill />
    </div>
  );
}
