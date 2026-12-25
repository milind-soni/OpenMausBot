import type { ReactNode } from "react";
import { settingsLinkPage } from "../../shared/settings-link";
import { isSettingsPage } from "./settings/settings-pages";
import { useStoreDispatch } from "@/state/store-select";

export { isUseMyComputerUrl } from "../../shared/use-my-computer";
export { withConnect } from "./team/ConnectHere";
/** A published page's link in a message opens like its card's Open. */
export { usePageOpener, withPageOpen } from "@/lib/page-open";

export const LINK_CLASS = "break-words text-accent underline decoration-accent/40 hover:decoration-accent [unicode-bidi:isolate]";
export const GITHUB_REF_CLASS =
  "inline-flex items-baseline gap-1 whitespace-nowrap rounded-full bg-inset px-1.5 align-baseline font-mono text-[0.88em] text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus [unicode-bidi:isolate]";

/** The Settings page an `openmausbot://settings/<page>` link in a chat line opens, or null for any other address. */
export function settingsLinkTarget(href: string) {
  const page = settingsLinkPage(href);
  return isSettingsPage(page) ? page : null;
}

/** A link in a chat line that opens one page of Settings. */
export function SettingsLink({ href, children }: { href: string; children?: ReactNode }) {
  const dispatch = useStoreDispatch();
  const page = settingsLinkTarget(href);
  if (!page) return <span className="break-words">{children}</span>;
  return <button type="button" className={`${LINK_CLASS} cursor-pointer text-start`} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: page })}>{children}</button>;
}

/** A Use my Mac link in an older bot message, as plain text. */
export function UseMyComputerLink({ children }: { children?: ReactNode }) {
  return <span className="break-words">{children}</span>;
}
