import type { ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";

import type { SignInState } from "@/hooks/use-sign-ins";
import { bundledLogo } from "@/lib/app-marks";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { serverLabel } from "@/lib/team-apps";
import { appMeta } from "../../../shared/skill-burger/apps";
import { ServiceIcon, type IconCard } from "../ServiceIcon";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { ROW_LINE, ROW_NAME } from "./look";

const FOCUS = "outline-none focus-visible:outline-2 focus-visible:outline-focus";
const ACTION = `flex h-9 shrink-0 items-center rounded-full px-3 text-[15px] leading-5 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink disabled:opacity-50 touch:h-10 ${FOCUS}`;

/** What an app's icon is drawn from, the same in every place. The logo service answers a name it does not know with a
 * placeholder of its own, so an app that only the catalog knows, and lists without a logo, goes by its site. */
export const appCard = (slug: string, label: string, listed?: Pick<IconCard, "logo" | "domain">): IconCard => {
  const known = appMeta(slug);
  return listed && !listed.logo && !known.domain ? { ...listed, slug, label } : { ...known, slug, label };
};

/** A logo is drawn to its edges, a mark is not: the padding lets both weigh the same. */
export const AppIcon = ({ slug, label, listed }: { slug: string; label: string; listed?: Pick<IconCard, "logo" | "domain"> }) =>
  <ServiceIcon card={appCard(slug, label, listed)} className="size-9 shrink-0 rounded-[10px] [&:is(img)]:p-1" />;

/** An MCP server's icon: a known site's mark, else its initial. Its address is never sent anywhere to look one up. */
export const serverCard = (name: string, host: string | null): IconCard => ({ label: serverLabel(name), domain: host && bundledLogo({ domain: host, label: name }) ? host : null, logo: null });

export const ServerIcon = ({ name, host }: { name: string; host: string | null }) => <ServiceIcon card={serverCard(name, host)} className="size-9 shrink-0 rounded-[10px]" />;

export interface RowAction { label: string; onPress: () => void; disabled?: boolean }

export function AppRow({ id, icon, name, line, wrong = false, action, link, menu }: {
  id: string;
  icon: ReactNode;
  name: string;
  line?: string;
  /** The line says what went wrong, so it is read in full. */
  wrong?: boolean;
  action?: RowAction;
  /** A page the browser did not open by itself. */
  link?: { label: string; url: string };
  menu?: SidebarMenuItem[];
}) {
  return (
    <li data-app-row={id} className="flex min-h-[54px] items-center gap-3 px-[9px] py-1">
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" className={ROW_NAME} title={name}>{name}</span>
        {line && <span role={wrong ? "alert" : "status"} className={cn(ROW_LINE, wrong && "whitespace-normal text-pretty break-words text-ink-secondary")}>{line}</span>}
      </span>
      {(link || action || menu?.length) && <span className="-me-1 flex shrink-0 items-center">
        {link && <a href={link.url} target="_blank" rel="noopener noreferrer" className={cn(ACTION, "text-ink")}>{link.label}</a>}
        {action && <button type="button" disabled={action.disabled} aria-label={`${action.label}: ${name}`} onClick={action.onPress} className={ACTION}>{action.label}</button>}
        {menu && menu.length > 0 && <SidebarPopoverMenu items={menu} ariaLabel={t("teamApps.actions", { app: name })} align="end"
          triggerClassName={`flex size-9 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.06] aria-expanded:text-ink touch:size-10 ${FOCUS}`}
          renderTrigger={() => <MoreHorizontal size={18} aria-hidden="true" />} />}
      </span>}
    </li>
  );
}

/** What a row says and offers while its sign-in runs or after it failed; null when none does. */
export function signingInRow(state: SignInState | undefined, { again, cancel }: { again: () => void; cancel: () => void }) {
  if (!state) return null;
  if (state.phase === "failed") return { line: state.reason || t("teamApps.notFinished"), wrong: true, action: { label: t("common.tryAgain"), onPress: again } };
  if (state.phase === "starting") return { line: t("teamApps.starting"), action: { label: t("common.cancel"), onPress: cancel } };
  return { line: t(state.url ? "teamApps.blocked" : "teamApps.waiting"), ...(state.url ? { link: { label: t("teamApps.openPage"), url: state.url } } : {}), action: { label: t("common.cancel"), onPress: cancel } };
}
