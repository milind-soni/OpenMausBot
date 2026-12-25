import type { ReactNode } from "react";
import { Check, ChevronRight, ChevronsUpDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { failureWords } from "@/lib/team-apps";
import { choiceItem } from "../bot-access/ShareControls";
import { Switch } from "../SettingsPrimitives";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { COLUMN_ROW, FIELD, GROUP_LABEL, PAGE_SIDE } from "./look";

export const ROW_VALUE = "min-w-0 truncate text-ink-tertiary";
/** A field as wide as the rows, so that its words stand under theirs. */
export const WIDE_FIELD = cn(FIELD, "px-2 touch:text-[16px]");
export const WRITING_FIELD = "block w-full resize-none overflow-hidden rounded-lg border border-ink/10 bg-app px-2 py-2 text-[15px] leading-5 text-ink [overflow-wrap:anywhere] placeholder:text-ink-tertiary focus:border-ink/30 focus:outline-none touch:text-[16px]";
/** What a row holds at its end besides its own press. */
export const ROW_BUTTON = "-my-1 -me-2 flex h-9 shrink-0 items-center justify-center rounded-lg px-2 text-[15px] leading-5 text-ink-secondary outline-none hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50 touch:min-h-11 touch:min-w-11";
const STILL_ROW = cn(COLUMN_ROW, "hover:bg-transparent");

interface Words {
  label: string;
  line?: ReactNode;
  /** The line says what went wrong, so it is read in full. */
  wrong?: boolean;
  /** Sentences, not names: read in full. */
  whole?: boolean;
  icon?: ReactNode;
}

function RowWords({ label, line, wrong, whole, icon }: Words) {
  return (
    <>
      {icon && <span className="flex w-7 shrink-0 justify-center">{icon}</span>}
      <span className="min-w-24 flex-1">
        <span dir="auto" className={cn("block", PAGE_SIDE, whole ? "text-pretty [overflow-wrap:anywhere]" : "truncate")}>{label}</span>
        {line && <span dir="auto" className={cn("block text-[14px]", PAGE_SIDE, wrong || whole ? "text-pretty" : "truncate", wrong ? "text-danger" : "text-ink-tertiary")}>{line}</span>}
      </span>
    </>
  );
}

export function PanelRow({ label, line, wrong, icon, value, opens = true, danger = false, onClick, ...rest }: Words & {
  value?: ReactNode;
  opens?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  "aria-expanded"?: boolean;
  "data-bot-page"?: string;
  "data-bot-action"?: string;
}) {
  return (
    <button type="button" {...rest} onClick={onClick} className={cn(COLUMN_ROW, danger && "text-danger")}>
      <RowWords {...{ label, line, wrong, icon }} />
      {value !== undefined && value !== "" && <span title={typeof value === "string" ? value : undefined} className={cn(ROW_VALUE, "max-w-[65%]")}>{value}</span>}
      {opens && <ChevronRight size={16} aria-hidden="true" className="-ms-1.5 shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>
  );
}

/** A row that says something and holds what is given for its end; with `onOpen`, its words open something. */
export function StillRow({ children, onOpen, label, line, wrong, whole, icon, ...rest }: Words & { children?: ReactNode; onOpen?: () => void; "data-bot-item"?: string }) {
  const words = <RowWords {...{ label, line, wrong, whole, icon }} />;
  return (
    <div {...rest} className={STILL_ROW}>
      {onOpen
        ? <button type="button" onClick={onOpen} className="-my-1.5 -ms-[9px] flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1.5 ps-[9px] text-start outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">{words}</button>
        : words}
      {children}
    </div>
  );
}

export function SwitchRow({ checked, onChange, name, disabled, more, ...words }: Words & {
  checked: boolean;
  onChange: () => void;
  /** What the switch is called, where the label alone does not say it. */
  name?: string;
  disabled?: boolean;
  more?: ReactNode;
  onOpen?: () => void;
  "data-bot-item"?: string;
}) {
  return <StillRow {...words}>{more}<Switch small checked={checked} disabled={disabled} aria-label={name ?? words.label} onClick={onChange} /></StillRow>;
}

export interface Choice<T extends string> { value: T; label: string; line?: string; disabled?: boolean }

/** A few choices, each a button that saves at once, the chosen one with a check. `again` lets that one be pressed too, for a choice that has not reached everything yet. */
export function ChoiceRows<T extends string>({ name, value, choices, onChoose, again = false, ...rest }: { name: string; value: T; choices: readonly Choice<T>[]; onChoose: (value: T) => void; again?: boolean; "data-bot-choices"?: string }) {
  return (
    <div role="group" aria-label={name} {...rest}>
      {choices.map((choice) => (
        <button key={choice.value} type="button" aria-pressed={choice.value === value} disabled={choice.disabled && choice.value !== value} data-bot-choice={choice.value}
          onClick={() => { if ((again || choice.value !== value) && !choice.disabled) onChoose(choice.value); }} className={COLUMN_ROW}>
          <RowWords label={choice.label} line={choice.line} whole />
          {choice.value === value && <Check size={16} aria-hidden="true" className="shrink-0" />}
        </button>
      ))}
    </div>
  );
}

/** One of many choices: the row names the chosen one and opens a menu of them. */
export function MenuRow<T extends string>({ label, value, choices, onChoose }: { label: string; value: T; choices: readonly Choice<T>[]; onChoose: (value: T) => void }) {
  const shown = choices.find((choice) => choice.value === value)?.label ?? value;
  return (
    <SidebarPopoverMenu ariaLabel={label} triggerLabel={`${label}: ${shown}`} align="end" triggerClassName={cn(COLUMN_ROW, "aria-expanded:bg-ink/[0.045]")}
      items={choices.map((choice) => choiceItem(choice.value, choice.label, choice.value === value, () => onChoose(choice.value)))}
      renderTrigger={() => <><RowWords label={label} /><span className={cn(ROW_VALUE, "max-w-[65%]")}>{shown}</span><ChevronsUpDown size={16} aria-hidden="true" className="-ms-1.5 shrink-0 text-ink-tertiary" /></>} />
  );
}

export function RowGroup({ label, children, ...rest }: { label: string; children: ReactNode; "data-bot-group"?: string }) {
  return (
    <section aria-label={label} {...rest} className="flex flex-col">
      <h4 className={cn(GROUP_LABEL, "pb-1")}>{label}</h4>
      {children}
    </section>
  );
}

export function RowNote({ children, wrong = false }: { children: ReactNode; wrong?: boolean }) {
  return <p role={wrong ? "alert" : undefined} className={cn("px-[9px] text-pretty text-[13px] leading-5", wrong ? "text-danger" : "text-ink-secondary")}>{wrong && typeof children === "string" ? failureWords(children) : children}</p>;
}
