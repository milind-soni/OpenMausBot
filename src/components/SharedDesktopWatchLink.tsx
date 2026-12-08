import { localVmWatchingRequest } from "@/lib/computer-requests";
import { t } from "@/lib/i18n";
import { serverFetch } from "@/lib/relay-server";

/** The packaged app is handed the desktop's own noVNC address: a system browser holds no session for the desktop proxy. */
export function SharedDesktopWatchLink({ href }: { href: string | undefined }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={() => void serverFetch(...localVmWatchingRequest()).catch(() => {})}
      className="settings-quiet cursor-pointer"
    >
      {t("vm.main.watch")}
    </a>
  );
}
