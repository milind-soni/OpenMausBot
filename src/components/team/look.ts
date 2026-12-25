import { cn } from "@/lib/cn";
import { ELEVATED_CONTROL, ELEVATED_HOVER } from "../elevated";

const FOCUS = "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** A round control at a corner of the window: search, new, apps, close. */
export const ROUND_BUTTON = `flex size-9 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:text-ink aria-pressed:text-ink touch:size-10 ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** The one labelled control at the end of a screen's header. */
export const HEADER_BUTTON = `flex h-9 shrink-0 items-center gap-2 rounded-full px-4 text-[15px] leading-5 text-ink touch:h-10 ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** Who a screen is with, in the middle of its header: a 24px face, then the name. */
export const HEADER_PILL = `flex h-10 min-w-0 max-w-full items-center gap-2 rounded-full ps-2 pe-3.5 text-[15px] leading-5 text-ink ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** Words keep their own direction and stand at the side the page reads from: an Arabic name beside its face in English. */
export const PAGE_SIDE = "ltr:text-left rtl:text-right";

/** A row of a list: a 36px face, a name and a line under it. */
export const LIST_ROW = `flex h-[54px] w-full min-w-0 items-center gap-3 rounded-xl px-[9px] text-start ${FOCUS}`;
export const ROW_NAME = `truncate text-[15px] leading-5 text-ink ${PAGE_SIDE}`;
export const ROW_LINE = `truncate text-[14px] leading-5 text-ink-tertiary ${PAGE_SIDE}`;

/** A row of a column beside the chat. */
export const COLUMN_ROW = "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-[9px] py-1.5 text-start text-[15px] leading-5 text-ink outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:opacity-50";

/** A page's column, and the quiet label over a group of its rows. */
export const PAGE_COLUMN = "mx-auto w-full max-w-[640px] px-4";
export const GROUP_LABEL = "px-[9px] text-[13px] leading-5 text-ink-secondary";

/** What stands still now, and the way on. */
export const STOPPED_LINE = "flex min-h-11 flex-wrap items-center gap-3 rounded-[22px] bg-card py-1 ps-4 pe-1 text-[15px] leading-5 text-ink-secondary";
/** The same where a chat's composer stands, for someone who can't write there now. */
export const COMPOSER_LINE = `${STOPPED_LINE} pointer-events-auto mx-4 mb-4`;

const BUTTON = "ui-button shrink-0 rounded-full px-4 text-[15px] font-normal leading-5";
const PRIMARY = `${BUTTON} ui-button-primary min-w-[68px]`;
const SECONDARY = `${BUTTON} border-transparent bg-ink/[0.07] hover:bg-ink/[0.11]`;

/** The one thing to do next, and the other way, on a page or in a column. */
export const PRIMARY_BUTTON = `${PRIMARY} h-9 touch:h-11`;
export const SECONDARY_BUTTON = `${SECONDARY} h-9 touch:h-11`;
/** The same in a dialog. */
export const DIALOG_PRIMARY = `${PRIMARY} h-8 touch:h-10`;
export const DIALOG_SECONDARY = `${SECONDARY} h-8 touch:h-10`;

/** A text field, and the label over it. */
export const FIELD = "h-9 w-full rounded-lg border border-ink/10 bg-app px-2.5 text-[15px] leading-5 text-ink placeholder:text-ink-tertiary focus:border-ink/30 focus:outline-none touch:h-11 touch:text-[16px]";
/** A field as wide as the rows, so that its words stand under theirs. */
export const WIDE_FIELD = cn(FIELD, "px-2 touch:text-[16px]");
export const FIELD_LABEL = "ps-2 text-[13px] leading-5 text-ink-secondary";
