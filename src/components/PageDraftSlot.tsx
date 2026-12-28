import { useState } from "react";

import { usePageDraft } from "@/state/page-drafts";
import { lazyScreen } from "./lazy-screens";

const LazyPageDraftCard = lazyScreen("PageDraftCard", async () => (await import("./app/PageDrawing")).PageDraftCard);

/** Where a new page appears while the bot still writes it; its code loads with the first one. */
export function PageDraftSlot({ threadId, botName, pane }: { threadId: string | undefined; botName: string; pane: HTMLElement | null }) {
  const [seen, setSeen] = useState(false);
  const writing = Boolean(usePageDraft(threadId));
  if (writing && !seen) setSeen(true);
  return threadId && (seen || writing) ? <LazyPageDraftCard key={threadId} threadId={threadId} botName={botName} pane={pane} /> : null;
}
