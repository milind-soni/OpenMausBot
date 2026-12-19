// The browser panel's Extensions menu and the icons pinned beside it: the extensions installed in this bot's browser, each
// opening its own page for the person holding the browser. The server picks the page from the extension's id; chrome://
// pages never open from here.
import { Pin, Puzzle } from "lucide-react";
import { useEffect, useRef } from "react";

import { t } from "@/lib/i18n";

export interface BrowserExtension {
  id: string;
  name: string;
  /** Its toolbar icon, as a data: image address; the menu shows the name's first letter without one. */
  icon?: string;
  /** Its icon shows in the toolbar beside the menu. */
  pinned: boolean;
}

/** Only an inline bitmap: an icon never loads anything from the network. */
const ICON = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

export function extensionsOf(value: unknown): BrowserExtension[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const { id, name, icon, pinned } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") return [];
    return [{ id, name, ...(typeof icon === "string" && ICON.test(icon) ? { icon } : {}), pinned: pinned === true }];
  });
}

function ExtensionIcon({ extension }: { extension: BrowserExtension }) {
  return extension.icon
    ? <img src={extension.icon} alt="" aria-hidden="true" draggable={false} className="size-4 shrink-0 object-contain" />
    : <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center rounded-sm bg-inset text-[10px] font-medium uppercase text-ink-secondary">{extension.name.trim().charAt(0)}</span>;
}

const item = "flex min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-1.5 text-left hover:bg-inset disabled:cursor-not-allowed disabled:opacity-40";
const button = "shrink-0 rounded-md p-1.5 text-ink-secondary hover:bg-inset hover:text-ink disabled:cursor-not-allowed disabled:opacity-40";

/** The pinned extensions' icons in the toolbar. A click opens the extension's popup in a new tab. Icons past the
 * group's width scroll into view. */
export function PinnedExtensions({ ready, extensions, onOpen }: {
  ready: boolean;
  extensions: readonly BrowserExtension[] | null;
  onOpen: (id: string) => void;
}) {
  const pinned = (extensions ?? []).filter((extension) => extension.pinned);
  if (pinned.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-[40%] shrink items-center overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:thin]" role="group" aria-label={t("browser.extensions.pinned")}>
      {pinned.map((extension) => (
        <button key={extension.id} type="button" className={button} disabled={!ready} aria-label={extension.name}
          title={ready ? extension.name : t("browser.extensions.takeControl")} onClick={() => onOpen(extension.id)}>
          <ExtensionIcon extension={extension} />
        </button>
      ))}
    </div>
  );
}

export function ExtensionsMenu({ ready, extensions, onList, onOpen, onPin }: {
  /** The person holds the browser, so an extension page can open. */
  ready: boolean;
  /** Null until the browser has sent its list. */
  extensions: readonly BrowserExtension[] | null;
  onList: () => void;
  onOpen: (id: string) => void;
  onPin: (id: string, pinned: boolean) => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  // Control can arrive while the menu is already open: ask for the list then too.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (ready && menu.current?.open) onList(); }, [ready]);
  return (
    <details ref={menu} className="relative shrink-0" onToggle={(event) => { if (event.currentTarget.open && ready) onList(); }}>
      <summary className="list-none cursor-pointer rounded-md p-1.5 text-ink-secondary hover:bg-inset hover:text-ink [&::-webkit-details-marker]:hidden" aria-label={t("browser.extensions.title")} title={t("browser.extensions.title")}><Puzzle size={16} /></summary>
      <div className="absolute right-0 bottom-full z-40 mb-2 max-h-[clamp(0px,calc(var(--browser-menu-room,100dvh)-1rem),20rem)] w-64 overflow-y-auto rounded-xl border border-hairline/50 bg-card p-1 text-[12px] text-ink shadow-xl" role="menu">
        <div className="px-3 pb-1 pt-1.5 text-[11px] text-ink-tertiary">{t("browser.extensions.title")}</div>
        {!ready ? <div className="px-3 py-1.5 text-ink-secondary">{t("browser.extensions.takeControl")}</div>
          : extensions && extensions.length === 0 ? <div className="px-3 py-1.5 text-ink-secondary">{t("browser.extensions.empty")}</div>
          : (extensions ?? []).map((extension) => (
            <div key={extension.id} className="flex items-center gap-0.5">
              <button type="button" role="menuitem" className={item} onClick={() => { menu.current?.removeAttribute("open"); onOpen(extension.id); }}>
                <ExtensionIcon extension={extension} />
                <span className="truncate">{extension.name}</span>
              </button>
              <button type="button" className={`${button} ${extension.pinned ? "text-ink" : ""}`} aria-pressed={extension.pinned}
                aria-label={t(extension.pinned ? "browser.extensions.unpin" : "browser.extensions.pin", { name: extension.name })}
                title={t(extension.pinned ? "browser.extensions.unpin" : "browser.extensions.pin", { name: extension.name })}
                onClick={() => onPin(extension.id, !extension.pinned)}>
                <Pin size={14} fill={extension.pinned ? "currentColor" : "none"} />
              </button>
            </div>
          ))}
      </div>
    </details>
  );
}
