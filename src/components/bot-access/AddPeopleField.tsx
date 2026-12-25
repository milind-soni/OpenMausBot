import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { UserPlus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { MENU_SHEET } from "../menu-recipe";
import { FIELD, ROW_LINE, ROW_NAME } from "../team/look";
import { GroupFace } from "../team/TeamRow";
import { EntryFace } from "./ShareControls";
import type { TeamPerson } from "@/state/team-people";

export type Suggestion =
  | { kind: "person"; key: string; person: TeamPerson }
  | { kind: "department"; key: string; name: string; count: number };

const EDGE = 8, GAP = 6, TALLEST = 300;

/** One field that finds who to add. `say` answers a search nobody new was found for; `onInvite` is offered with it. */
export function AddPeopleField({ ref, suggest, say, onAdd, onInvite }: {
  ref?: Ref<HTMLInputElement>;
  suggest: (query: string) => Suggestion[];
  say: (query: string) => { text: string; invite: boolean };
  onAdd: (one: Suggestion) => void;
  onInvite?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [box, setBox] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const field = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const found = open ? suggest(query) : [];
  const answer = open && found.length === 0 ? say(query) : null;
  const invites = Boolean(answer?.invite && onInvite);
  const count = invites ? 1 : found.length;
  const current = Math.min(active, count - 1);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const at = field.current?.getBoundingClientRect();
      if (!at) return;
      const top = at.bottom + GAP;
      setBox({ left: at.left, top, width: at.width, maxHeight: Math.min(TALLEST, Math.max(120, (window.visualViewport?.height ?? window.innerHeight) - top - EDGE)) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open]);
  useEffect(() => { if (open) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" }); }, [open, current]);

  const close = () => { setQuery(""); setActive(0); setOpen(false); };
  const pick = (index: number) => {
    if (invites) onInvite!();
    else if (found[index]) onAdd(found[index]);
    else return;
    close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (imeComposing(event.nativeEvent)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      pick(current);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) setOpen(true);
      else if (count) setActive((current + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
    }
  };
  const option = (index: number) => ({
    id: `${listId}-${index}`, role: "option", "aria-selected": index === current,
    onPointerMove: () => setActive(index), onClick: () => pick(index),
    className: cn("flex min-h-12 w-full shrink-0 cursor-pointer items-center gap-3 rounded-lg px-2 py-1 text-start", index === current && "bg-menu-hover"),
  });
  return (
    <div ref={field}>
      <input ref={ref} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} value={query} placeholder={t("share.add")} aria-label={t("share.add")}
        role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={open && count ? `${listId}-${current}` : undefined}
        onChange={(event) => { setQuery(event.target.value); setActive(0); setOpen(event.target.value.trim() !== ""); }}
        onClick={() => setOpen(true)} onBlur={() => setOpen(false)} onKeyDown={onKeyDown} className={FIELD} />
      {open && createPortal(
        <div ref={list} data-share-suggestions="" onMouseDown={(event) => event.preventDefault()} style={box ? { position: "fixed", ...box } : { position: "fixed", visibility: "hidden" }}
          className={cn(MENU_SHEET, "z-[60] overflow-y-auto overscroll-contain")}>
          {answer && <p role="status" className="px-2 py-1.5 text-[14px] leading-5 text-ink-tertiary">{answer.text}</p>}
          <div id={listId} role="listbox" aria-label={t("share.add")} className="flex flex-col empty:hidden">
            {invites && <div {...option(0)} data-share-invite="">
              <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-raised text-ink-secondary"><UserPlus size={16} /></span>
              <span className={ROW_NAME}>{t("sidebar.invitePeople")}</span>
            </div>}
            {found.map((one, index) => (
              <div key={one.key} {...option(index)} data-share-suggestion={one.key}>
                {one.kind === "person" ? <EntryFace person={one.person} size={36} /> : <GroupFace />}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span dir="auto" className={ROW_NAME}>{one.kind === "person" ? one.person.name : one.name}</span>
                  <span className={ROW_LINE}>{one.kind === "person" ? one.person.email : peopleCount(one.count)}</span>
                </span>
              </div>
            ))}
          </div>
        </div>, document.body)}
    </div>
  );
}

export const peopleCount = (count: number): string => (count === 1 ? t("team.people.countOne") : t("team.people.countMany", { count }));
