import type { ReactNode, Ref } from "react";
import { Check, ChevronLeft, ChevronRight, Trash2, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { MAUS_COLORS, type MausColor } from "@/lib/mascot";
import { ELEVATED_CONTROL, ELEVATED_HOVER } from "../elevated";
import { Switch } from "../SettingsPrimitives";

export const rowCls = "flex min-h-[46px] items-center gap-2.5 px-3.5 py-[11px] in-data-bot-column:min-h-11 in-data-bot-column:rounded-xl in-data-bot-column:px-[9px] in-data-bot-column:py-2";
export const roundButtonCls = `flex size-[34px] shrink-0 items-center justify-center rounded-full text-ink ${ELEVATED_CONTROL} ${ELEVATED_HOVER} [:root[data-skin=daylight]_&]:shadow-[0_1px_3px_rgb(28_28_28/0.12)] [:root[data-skin=classic-daylight]_&]:shadow-[0_1px_3px_rgb(28_28_28/0.12)]`;
const titleCls = "text-[14px] font-medium text-ink in-data-bot-column:text-[15px] in-data-bot-column:font-normal in-data-bot-column:leading-5";
const hintCls = "mt-px text-[13px] leading-[1.35] text-ink-secondary";
export const buttonCls =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-[8px] bg-control px-3.5 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
/** Vertical rhythm between stacked panel cards and sections (matches sub-page `pageSurfaceCls`). The stack's gap
 * spaces its cards, so a card label inside it drops the top margin it keeps everywhere else. */
export const panelTabStackCls = "flex flex-col gap-3 [&_[data-card-label]]:mt-0";
/** Padding under an accordion header in side panels with card stacks. */
export const sidePanelSectionBodyCls = "px-4 pb-4 pt-4";

export function CardLabel({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div data-card-label="" className="mx-3.5 mb-2 mt-5 flex min-h-5 items-center justify-between gap-3 text-[13px] font-semibold text-ink-secondary in-data-bot-column:mx-[9px] in-data-bot-column:mb-1 in-data-bot-column:font-normal">
      <span className="min-w-0 truncate">{children}</span>
      {action}
    </div>
  );
}

export function ListHeading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div data-card-label="" className="mx-3.5 mb-2 mt-5 flex min-h-6 items-center justify-between gap-3">
      <span className="min-w-0 truncate text-[13px] font-medium text-ink">{children}</span>
      {action && <div className="-me-1 flex shrink-0 items-center gap-0.5">{action}</div>}
    </div>
  );
}

export function ShowMoreRow({ onClick, ...rest }: { onClick: () => void; "data-panel-page"?: string }) {
  return (
    <button
      type="button"
      {...rest}
      onClick={onClick}
      className="group flex w-full items-center justify-center gap-1 py-2 text-[13px] text-ink-secondary transition-colors hover:text-ink motion-reduce:transition-none"
    >
      {t("botPanel.showMore")}
      <ChevronRight size={12} aria-hidden="true" className="transition-transform duration-[120ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:translate-x-0.5 group-focus-visible:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5 rtl:group-focus-visible:-translate-x-0.5 motion-reduce:transition-none" />
    </button>
  );
}

export const labelIconButtonCls = "flex size-6 shrink-0 items-center justify-center rounded-[6px] text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink motion-reduce:transition-none";

export const panelCardSurfaceCls = (advanced: boolean) => cn(
  "overflow-hidden max-md:rounded-[16px] max-md:border-hairline max-md:bg-card",
  "in-data-bot-column:rounded-none in-data-bot-column:border-0 in-data-bot-column:bg-transparent in-data-bot-column:ring-0 max-md:in-data-bot-column:rounded-none max-md:in-data-bot-column:border-0 max-md:in-data-bot-column:bg-transparent",
  advanced ? "rounded-[12px] border border-ink/[0.04] bg-ink/[0.03]" : "rounded-[12px] bg-composer ring-1 ring-inset ring-ink/[0.06] max-md:border max-md:ring-0",
);

export function Card({ label, action, anchor, children }: { label?: ReactNode; action?: ReactNode; anchor?: string; children: ReactNode }) {
  const advanced = useAdvancedMode();
  return (
    <section data-panel-card={anchor}>
      {label ? <CardLabel action={action}>{label}</CardLabel> : <div data-card-spacer="" className="h-3.5 in-data-bot-column:hidden" />}
      <div data-panel-card-surface="" className={cn("divide-y divide-ink/[0.05] in-data-bot-column:divide-y-0", panelCardSurfaceCls(advanced))}>
        {children}
      </div>
    </section>
  );
}

export function SettingsGroup({ label, anchor, children }: { label: string; anchor: string; children: ReactNode }) {
  return (
    <section data-panel-card={anchor} className={panelCardSurfaceCls(false)}>
      <h4 className="px-3.5 pb-0.5 pt-2.5 text-[12px] font-medium text-ink-secondary">{label}</h4>
      <div className="divide-y divide-ink/[0.05] [&>*]:min-h-10 [&>*]:py-2">{children}</div>
    </section>
  );
}

export function RowText({ title, hint }: { title: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0 flex-1">
      <div className={titleCls}>{title}</div>
      {hint && <div className={hintCls}>{hint}</div>}
    </div>
  );
}

export function RowIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center text-ink-secondary in-data-bot-column:hidden max-md:size-8 max-md:rounded-full max-md:bg-ink/[0.05]" aria-hidden="true">
      <Icon size={16} />
    </span>
  );
}

export function BotSwitch({ color, checked, ...props }: Parameters<typeof Switch>[0] & { color: MausColor }) {
  const greyBot = color === "silver" || color === "chrome";
  return <Switch {...props} checked={checked} style={checked && !greyBot ? { backgroundColor: MAUS_COLORS[color] } : undefined} />;
}

export function SwitchRow({ title, hint, icon, checked, onChange, disabled, color, label, tooltip, extra, ...rest }: {
  title: ReactNode;
  hint?: ReactNode;
  icon?: LucideIcon;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  color: MausColor;
  label?: string;
  tooltip?: string;
  extra?: ReactNode;
  "data-panel-row"?: string;
}) {
  return (
    <div {...rest} className={rowCls}>
      {icon && <RowIcon icon={icon} />}
      <RowText title={title} hint={hint} />
      {extra}
      <BotSwitch
        color={color}
        checked={checked}
        disabled={disabled}
        title={tooltip}
        aria-label={label ?? (typeof title === "string" ? title : undefined)}
        onClick={onChange}
        className="disabled:cursor-not-allowed"
      />
    </div>
  );
}

export function NavRow({ title, hint, value, icon, onClick, drill = true, danger = false, disabled, tooltip, ...rest }: {
  title: ReactNode;
  hint?: ReactNode;
  value?: ReactNode;
  icon?: LucideIcon;
  onClick: () => void;
  drill?: boolean;
  danger?: boolean;
  disabled?: boolean;
  tooltip?: string;
  ref?: Ref<HTMLButtonElement>;
  "data-panel-row"?: string;
  "data-panel-page"?: string;
}) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled}
      title={tooltip}
      onClick={onClick}
      className={cn(rowCls, "w-full text-left enabled:hover:bg-ink/[0.03] disabled:cursor-default disabled:opacity-45")}
    >
      {icon && <RowIcon icon={icon} />}
      <div className="min-w-[30%] flex-1">
        <div className={cn(titleCls, danger && "text-danger")}>{title}</div>
        {hint && <div className={hintCls}>{hint}</div>}
      </div>
      {value !== undefined && value !== null && value !== "" && (
        <span className="inline-flex min-w-0 max-w-[65%] items-center gap-1 text-[13px] text-ink-secondary"><span className="truncate" title={typeof value === "string" ? value : undefined}>{value}</span></span>
      )}
      {drill && <ChevronRight size={15} className="shrink-0 text-ink-tertiary" aria-hidden="true" />}
    </button>
  );
}

export function ItemRow({ title, hint, icon, children, ...rest }: {
  title: ReactNode;
  hint?: ReactNode;
  icon?: LucideIcon;
  children?: ReactNode;
  "data-panel-row"?: string;
}) {
  return (
    <div {...rest} className={rowCls}>
      {icon && <RowIcon icon={icon} />}
      <RowText title={title} hint={hint} />
      {children}
    </div>
  );
}

export function ColRow({ children, ...rest }: { children: ReactNode; "data-panel-row"?: string }) {
  return <div {...rest} className={cn(rowCls, "flex-col items-stretch gap-[9px]")}>{children}</div>;
}

export function NoteRow({ children, tone }: { children: ReactNode; tone?: "warn" }) {
  return (
    <div className={rowCls}>
      <div className={cn("text-[13px] leading-[1.35]", tone === "warn" ? "text-warning" : "text-ink-secondary")}>{children}</div>
    </div>
  );
}

export function LinkRow({ children, onClick, icon: Icon = ChevronRight, ...rest }: {
  children: ReactNode;
  onClick: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
  "data-panel-link"?: string;
}) {
  return (
    <button type="button" {...rest} onClick={onClick} className="flex w-full items-center gap-2 px-3.5 py-[11px] text-left text-[13px] text-ink-secondary in-data-bot-column:min-h-11 in-data-bot-column:rounded-xl in-data-bot-column:px-[9px] in-data-bot-column:text-[15px] in-data-bot-column:text-ink in-data-bot-column:hover:bg-ink/[0.045] enabled:hover:text-ink disabled:opacity-50">
      <span className="min-w-0 flex-1">{children}</span>
      <Icon size={14} className="shrink-0" aria-hidden="true" />
    </button>
  );
}

export interface SegmentOption<V extends string> {
  value: V;
  label: ReactNode;
  disabled?: boolean;
  tooltip?: string;
}

export function Segmented<V extends string>({ options, value, onChange, label, attr }: {
  options: readonly SegmentOption<V>[];
  value: string | null | undefined;
  onChange: (value: V) => void;
  label: string;
  attr: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex w-full rounded-full bg-ink/[0.05] p-[3px] in-data-bot-column:mx-[9px] in-data-bot-column:w-auto">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          {...{ [attr]: option.value }}
          aria-pressed={value === option.value}
          disabled={option.disabled}
          title={option.tooltip}
          onClick={() => onChange(option.value)}
          className={cn(
            "min-w-0 flex-auto truncate whitespace-nowrap rounded-full px-1.5 py-1.5 text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            value === option.value ? "bg-ink/[0.14] text-ink" : "text-ink-secondary enabled:hover:text-ink",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SegmentedRow<V extends string>({ title, hint, footer, ...segmented }: Parameters<typeof Segmented<V>>[0] & {
  title?: ReactNode;
  hint?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <ColRow data-panel-row={segmented.attr}>
      {(title || hint) && <RowText title={title} hint={hint} />}
      <Segmented {...segmented} />
      {footer}
    </ColRow>
  );
}

export function TrashButton({ label, onClick, disabled, ...rest }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  "data-panel-action"?: string;
}) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-tertiary hover:bg-ink/[0.05] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Trash2 size={14} aria-hidden="true" />
    </button>
  );
}

export function RadioRow({ title, hint, checked, onClick, disabled, ...rest }: {
  title: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onClick: () => void;
  disabled?: boolean;
  "data-panel-choice"?: string;
}) {
  return (
    <button
      type="button"
      {...rest}
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className={cn(rowCls, "w-full text-left enabled:hover:bg-ink/[0.03] disabled:cursor-not-allowed disabled:opacity-50")}
    >
      <RowText title={title} hint={hint} />
      <span className="flex w-4 shrink-0 text-ink">{checked && <Check size={16} aria-hidden="true" />}</span>
    </button>
  );
}

export function TextRow({ value, placeholder, label, action, disabled, onChange, onSubmit, ...rest }: {
  value: string;
  placeholder: string;
  label: string;
  action: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  "data-panel-form"?: string;
}) {
  return (
    <form
      {...rest}
      className={rowCls}
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim() && !disabled) onSubmit();
      }}
    >
      <input
        value={value}
        placeholder={placeholder}
        aria-label={label}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-2.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent-border disabled:opacity-50"
      />
      <button type="submit" disabled={disabled || !value.trim()} className={buttonCls}>{action}</button>
    </form>
  );
}

export const headerIconButtonCls = "flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] touch:size-10 motion-reduce:transition-none";

export function PageHeader({ back, title, action, onBack }: { back: string; title: string; action?: ReactNode; onBack: () => void }) {
  const backTo = t("botPanel.backTo", { page: back });
  return (
    <div data-panel-page-header="" className="flex h-[34px] min-w-0 flex-1 items-center gap-0.5">
      <button
        type="button"
        data-panel-back
        onClick={onBack}
        aria-label={backTo}
        title={backTo}
        className={cn(headerIconButtonCls, "-ms-1.5 text-ink")}
      >
        <ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" />
      </button>
      <h3 className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em] text-ink" title={title}>{title}</h3>
      {action && <div className="-me-1.5 flex shrink-0 items-center gap-0.5">{action}</div>}
    </div>
  );
}

export function PageIntro({ children }: { children: ReactNode }) {
  return <p className="mx-1 text-[13px] leading-normal text-ink-secondary in-data-bot-column:mx-[9px]">{children}</p>;
}
