import { ELEVATED_CONTROL, ELEVATED_HOVER } from "../elevated";

const FOCUS = "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** A round control at a corner of the window: search, new, apps, close. */
export const ROUND_BUTTON = `flex size-9 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:text-ink aria-pressed:text-ink touch:size-10 ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** The one labelled control at the end of a screen's header. */
export const HEADER_BUTTON = `flex h-9 shrink-0 items-center gap-2 rounded-full px-4 text-[15px] leading-5 text-ink touch:h-10 ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** Who a screen is with, in the middle of its header: a 24px face, then the name. */
export const HEADER_PILL = `flex h-10 min-w-0 max-w-full items-center gap-2 rounded-full ps-2 pe-3.5 text-[15px] leading-5 text-ink ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${FOCUS}`;

/** A row of a list: a 36px face, a name and a line under it. */
export const LIST_ROW = `flex h-[54px] w-full min-w-0 items-center gap-3 rounded-xl px-[9px] text-start ${FOCUS}`;
export const ROW_NAME = "truncate text-[15px] leading-5 text-ink";
export const ROW_LINE = "truncate text-[14px] leading-5 text-ink-tertiary";

/** A page's column, and the quiet label over a group of its rows. */
export const PAGE_COLUMN = "mx-auto w-full max-w-[640px] px-4";
export const GROUP_LABEL = "px-[9px] text-[13px] leading-5 text-ink-secondary";

/** A text field, and the label over it. */
export const FIELD = "h-9 w-full rounded-lg bg-inset px-2.5 text-[15px] leading-5 text-ink ring-1 ring-inset ring-ink/[0.07] placeholder:text-ink-tertiary focus:outline-none focus:ring-ink/25 touch:h-11";
export const FIELD_LABEL = "ps-2 text-[13px] leading-5 text-ink-secondary";
