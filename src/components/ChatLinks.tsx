import { useEffect, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { useTeamShell } from "@/lib/team-shell";
import { settingsLinkPage } from "../../shared/settings-link";
import { ConnectHere } from "./lazy-views";
import { isSettingsPage } from "./settings/settings-pages";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

export { isUseMyComputerUrl } from "../../shared/use-my-computer";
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

const TEAM_PAGE = /\/team\/[^/?#]+(?:\/apps)?$/;
export const CONNECT_SPOT = "inline-flex flex-wrap items-center gap-2 align-middle";
export const CONNECT_PILL = "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink/[0.09] px-3 align-middle text-[14px] leading-5 text-ink hover:bg-ink/[0.14] outline-none focus-visible:outline-2 focus-visible:outline-focus touch:h-10 touch:px-4";

/** A message's link; one to the page where a bot sends this person to connect their own account is a Connect button. */
export const withConnect = (href: string, link: ReactNode, messageId?: string): ReactNode => (TEAM_PAGE.test(href) ? <ConnectLink href={href} messageId={messageId}>{link}</ConnectLink> : link);

/** Until the button's code is here its shape holds the place, and if it never comes the link stays a link. */
function ConnectLink({ href, messageId, children }: { href: string; messageId?: string; children: ReactNode }) {
  const shell = useTeamShell();
  const here = useStoreSelector(({ config }) => {
    const team = config?.team, page = team?.cloudPage && `${team.cloudPage}/team/${encodeURIComponent(team.id)}`;
    return Boolean(page) && (href === page || href === `${page}/apps`);
  });
  const button = shell && here;
  const [code, setCode] = useState<"coming" | "here" | "gone">("coming");
  useEffect(() => {
    if (button) void ConnectHere.preload().then(() => setCode("here"), () => setCode("gone"));
  }, [button]);
  if (!button || code === "gone") return children;
  return code === "here" ? <ConnectHere messageId={messageId} /> : <span className={CONNECT_SPOT}><span className={CONNECT_PILL}>{t("connectors.action.connect")}</span></span>;
}
