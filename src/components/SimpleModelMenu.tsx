import { useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, EyeOff, Lightbulb, Loader2, LogIn, RefreshCw, Search, Settings, Sparkles, Star, X } from "lucide-react";
import type { Bot, InstanceInfo } from "@/state/store";
import type { EffortLevel } from "../../shared/wire";
import { customSignInEngine } from "../../shared/engine-sign-in";
import { nameBesideMark, type MenuGroup, type MenuModelRow, type SimpleMenu } from "@/lib/simple-model-menu";
import { FavoriteStar } from "./FavoriteStar";
import { HideModelButton } from "./HideModelButton";
import { modelOptionLabel } from "@/lib/model-label";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";
import { UsageAtLimit, UsageGauges } from "./EngineUsage";
import { InstanceProviderMark } from "./ProviderIcons";
import { MENU_GUTTER, MENU_ICON, MENU_LABEL, MENU_LINE, MENU_NOTE, MENU_ROW, MENU_SEPARATOR, MENU_TRAILING, SIMPLE_MENU_META, SIMPLE_MENU_ROW } from "./menu-recipe";
import { effortLabel } from "./ModelPicker";

export type SimpleThinking =
  | { levels: readonly EffortLevel[]; current?: EffortLevel; onPick: (level: EffortLevel) => void; onReset: () => void }
  | { variants: readonly { id: string; label: string }[]; current?: string; hint?: string; onPick: (id: string) => void; onReset: () => void };

export interface SimpleMenuActions {
  onQuery: (query: string) => void;
  onPick: (instance: InstanceInfo, model: string, variant?: string) => void;
  onPickCurrent: () => void;
  onFollowBot: () => void;
  onToggle: (instance: InstanceInfo) => void;
  onSetUp: (instance: InstanceInfo, keyboard: boolean) => void;
  onCheckAgain: (instance: InstanceInfo) => void;
  /** Opens the provider settings; left out where they live on another computer. */
  onManage?: () => void;
  onResetVariant?: () => void;
}

export interface SimpleModelListProps extends SimpleMenuActions {
  menu: SimpleMenu;
  query: string;
  bot: Pick<Bot, "name" | "color" | "avatarUrl" | "avatarCrop" | "avatarZoom" | "avatarFocusX" | "avatarFocusY" | "mascotBody">;
  botModel: { label: string; title: string; resetsNewThreads?: boolean; disabled?: boolean; disabledReason?: string };
  thinking?: SimpleThinking | null;
  idPrefix: string;
  /** Left out where the list is one AI's and something above it already names that AI. */
  headings?: boolean;
}

/** The menu asks three things on its first page, and opens a page of choices for the AI and for the model. */
export type SimplePage = "main" | "ai" | "model";

export interface SimpleModelMenuProps extends SimpleModelListProps {
  page: SimplePage;
  onPage: (page: SimplePage, keyboard: boolean) => void;
}

const Gutter = ({ children }: { children?: ReactNode }) => <span className={MENU_GUTTER}>{children}</span>;
const Forward = () => <ChevronRight size={16} className={MENU_TRAILING} aria-hidden="true" />;

/** A model's name and its secondary label, each on its own line so a long name never eats the label beside it. */
function RowLines({ label, children }: { label: ReactNode; children?: ReactNode }) {
  return (
    <span data-simple-model-text className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{label}</span>
      {children}
    </span>
  );
}

function MenuModel({ instance, row, onPick }: { instance: InstanceInfo; row: MenuModelRow; onPick: SimpleMenuActions["onPick"] }) {
  const { option } = row;
  const reason = row.blocked ? t(option.needsCliUpdate ? "chat.claudeUpdate.offer" : "model.orgBlocked") : undefined;
  return (
    <div className="group/model relative">
    <button
      type="button"
      data-menu-row
      data-org-blocked={row.blocked || undefined}
      disabled={row.blocked}
      aria-pressed={row.current}
      aria-label={[modelOptionLabel(option), option.provider, row.detail, reason].filter(Boolean).join(" · ")}
      title={[modelOptionLabel(option), option.provider, row.detail, reason].filter(Boolean).join(" · ")}
      tabIndex={-1}
      onClick={() => onPick(instance, row.model ?? option.id, row.variant)}
      className={cn(SIMPLE_MENU_ROW, "peer/row pe-14")}
    >
      <Gutter />
      <RowLines label={row.label}>
        {row.route && <span data-simple-route className={SIMPLE_MENU_META}>{row.route}</span>}
        {row.detail && <span data-simple-model-detail className={SIMPLE_MENU_META}>{row.detail}</span>}
        {reason && <span data-simple-org-blocked className={SIMPLE_MENU_META}>{reason}</span>}
      </RowLines>
      {row.current && <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />}
    </button>
    <FavoriteStar instanceId={instance.instanceId} model={option.id} name={modelOptionLabel(option)} />
    <HideModelButton instanceId={instance.instanceId} model={row.option.nativeModel ?? option.id} name={modelOptionLabel(option)} current={row.current} />
    </div>
  );
}

function GroupBody({ group, props }: { group: MenuGroup; props: SimpleModelListProps }) {
  const { instance, body } = group;
  switch (body.kind) {
    case "policy":
      return (
        <div data-simple-policy className="flex flex-col gap-0.5 py-1 pl-8 pr-2">
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("policy.managedBy", { organization: body.organization })}</p>
          <p className="text-[12px] leading-4 text-ink-tertiary">{t(body.team ? "policy.teamModelBlocked" : "policy.modelBlocked", { organization: body.organization })}</p>
        </div>
      );
    case "setUp":
    case "signIn":
      return (
        <button type="button" data-menu-row data-simple-set-up tabIndex={-1} onClick={(event) => props.onSetUp(instance, event.detail === 0)}
          title={t("model.simple.needsSetup", { name: group.account ?? group.provider })} className={MENU_ROW}>
          <Gutter>{body.kind === "setUp" ? <Download size={16} className={MENU_ICON} aria-hidden="true" /> : <LogIn size={16} className={MENU_ICON} aria-hidden="true" />}</Gutter>
          <span className="min-w-0 flex-1 truncate">{body.kind === "setUp" ? t("model.simple.setUp") : t("model.simple.signIn")}</span>
          <Forward />
        </button>
      );
    case "empty":
      return body.loading ? (
        <div role="status" className={cn(MENU_LINE, "text-ink-tertiary")}>
          <Gutter><Loader2 size={14} className="animate-spin" aria-hidden="true" /></Gutter>
          <span className="min-w-0 flex-1 truncate">{t("model.loadingModels", { name: group.provider })}</span>
        </div>
      ) : (
        <>
          <p className={cn(MENU_NOTE, "pl-8")}>{t("model.simple.noModels")}</p>
          <button type="button" data-menu-row data-simple-refresh tabIndex={-1} disabled={props.menu.busy} onClick={() => props.onCheckAgain(instance)} className={MENU_ROW}>
            <Gutter>
              {props.menu.busy
                ? <Loader2 size={14} className="animate-spin text-ink-secondary" aria-hidden="true" />
                : <RefreshCw size={16} className={MENU_ICON} aria-hidden="true" />}
            </Gutter>
            <span className="min-w-0 flex-1 truncate">{t("common.checkAgain")}</span>
          </button>
        </>
      );
    case "models":
      return (
        <>
          {body.rows.map((row, index) => (
            <div key={row.option.id} className="contents">
              {index === body.localFrom && !customSignInEngine(instance) && <div className={cn(MENU_LABEL, "pl-8 font-normal")}>{t("model.localModels")}</div>}
              <MenuModel instance={instance} row={row} onPick={props.onPick} />
            </div>
          ))}
          {body.probing && (
            <div role="status" className={cn(MENU_LINE, "text-ink-tertiary")}>
              <Gutter><Loader2 size={14} className="animate-spin" aria-hidden="true" /></Gutter>
              <span className="min-w-0 flex-1 truncate">{customSignInEngine(instance) ? t("model.loadingModels", { name: group.provider }) : t("model.lookingLocal")}</span>
            </div>
          )}
          {body.signInForOwn && (
            <button type="button" data-menu-row data-simple-sign-in tabIndex={-1} onClick={(event) => props.onSetUp(instance, event.detail === 0)} className={MENU_ROW}>
              <Gutter><LogIn size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
              <span className="min-w-0 flex-1 truncate">{t("model.simple.signInForOwn", { name: group.provider })}</span>
              <Forward />
            </button>
          )}
          {body.toggle && (
            <div className={cn(body.toggle === "less" && "sticky bottom-0 z-[1] -mx-1.5 bg-linear-to-b from-transparent to-menu to-[12px] px-1.5 pt-3")}>
              <button type="button" data-menu-row data-simple-show-all tabIndex={-1} aria-expanded={body.toggle === "less"}
                onClick={() => props.onToggle(instance)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink focus:text-ink")}>
                <Gutter />
                <span className="min-w-0 flex-1 truncate">{body.toggle === "less" ? t("model.showSuggested") : t("model.showAll", { count: body.total })}</span>
                {body.toggle === "less"
                  ? <ChevronUp size={16} className={MENU_TRAILING} aria-hidden="true" />
                  : <ChevronDown size={16} className={MENU_TRAILING} aria-hidden="true" />}
              </button>
            </div>
          )}
        </>
      );
  }
}

/** Thinking shows its steps at once, under a plain label: a row that folded them away read as a dropdown nobody opened. */
function Thinking({ thinking, labelId }: { thinking: SimpleThinking; labelId: string }) {
  const pill = (pressed: boolean) => cn(
    "h-8 min-w-0 truncate rounded-full px-1.5 text-[13px] leading-4 transition-colors",
    pressed ? "bg-ink/[0.1] font-medium text-ink" : "text-ink-secondary hover:text-ink",
  );
  const heading = (
    <div className={cn(MENU_LINE, "text-ink")}>
      <Gutter><Lightbulb size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
      <span id={labelId} className="min-w-0 flex-1 truncate">{t("botSettings.simple.thinking")}</span>
    </div>
  );
  if ("variants" in thinking) {
    const unset = thinking.current === undefined || !thinking.variants.some((option) => option.id === thinking.current);
    return (
      <div data-simple-thinking className="flex flex-col">
        {heading}
        <div>
          <div data-simple-effort role="group" aria-labelledby={labelId} className="m-1 flex flex-wrap gap-1 rounded-[18px] bg-ink/[0.05] p-[3px]">
            <button type="button" data-effort-pill data-effort-auto aria-pressed={thinking.current === undefined} tabIndex={unset ? 0 : -1}
              title={t("model.variant.clearHint")} onClick={thinking.onReset} className={pill(thinking.current === undefined)}>
              {t("model.variant.session")}
            </button>
            {thinking.variants.map((option) => (
              <button
                key={option.id}
                type="button"
                data-effort-pill
                data-variant-pill={option.id}
                aria-pressed={thinking.current === option.id}
                tabIndex={thinking.current === option.id ? 0 : -1}
                title={t("model.variant.use", { variant: option.label })}
                onClick={() => thinking.onPick(option.id)}
                className={pill(thinking.current === option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          {thinking.hint && (
            <p className="px-2 pb-1 text-[12px] leading-4 text-ink-tertiary">{thinking.hint}</p>
          )}
        </div>
      </div>
    );
  }
  const levels = thinking;
  const auto = levels.current === undefined;
  return (
    <div data-simple-thinking className="flex flex-col">
      {heading}
      <div>
        <div data-simple-effort role="group" aria-labelledby={labelId} className="m-1 grid rounded-full bg-ink/[0.05] p-[3px]"
          style={{ gridTemplateColumns: `repeat(${levels.levels.length + 1}, auto)` }}>
          <button type="button" data-effort-pill data-effort-auto aria-pressed={auto} tabIndex={auto ? 0 : -1}
            title={t("model.simple.thinkingDefault")} onClick={levels.onReset} className={pill(auto)}>
            {t("model.simple.auto")}
          </button>
          {levels.levels.map((level) => (
            <button
              key={level}
              type="button"
              data-effort-pill
              aria-pressed={levels.current === level}
              tabIndex={levels.current === level ? 0 : -1}
              title={t("model.simple.thinkingLevel", { level: effortLabel(level) })}
              onClick={() => levels.onPick(level)}
              className={pill(levels.current === level)}
            >
              {effortLabel(level)}
            </button>
          ))}
        </div>
        <p data-simple-effort-auto={auto || undefined} className="px-2 pb-1 text-[12px] leading-4 text-ink-tertiary">
          {auto ? t("model.simple.thinkingAuto") : t(`model.simple.effortHint.${levels.current!}`)}
        </p>
      </div>
    </div>
  );
}

/** Every listed AI's models in one list: the selected model on top, then each AI's under its heading. */
export function SimpleModelList(props: SimpleModelListProps) {
  const { menu, query, idPrefix, headings = true } = props;
  const [showHidden, setShowHidden] = useState(false);
  const current = menu.current;
  const top = Boolean(current || menu.follow);
  const onlyLocal = menu.groups.length > 0 && menu.groups.every(({ instance }) => instance.access === "custom" && !customSignInEngine(instance));
  return (
    <div data-simple-model-menu className="flex min-h-0 flex-1 flex-col">
      {menu.search && (
        <div data-simple-model-search className="group/search flex h-9 shrink-0 items-center gap-2 border-b-[0.5px] border-ink/10 pl-3.5 pr-2">
          <Search size={16} className="shrink-0 text-ink-tertiary group-focus-within/search:text-ink-secondary" aria-hidden="true" />
          <input
            data-menu-search
            value={query}
            onChange={(event) => props.onQuery(event.target.value)}
            placeholder={t("model.search")}
            aria-label={t(onlyLocal ? "model.searchLocal" : "model.search")}
            className="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] text-ink outline-none placeholder:text-ink-tertiary"
          />
          {query && (
            <button type="button" aria-label={t("model.simple.clearSearch")} onClick={() => props.onQuery("")}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink">
              <X size={14} aria-hidden="true" />
            </button>
          )}
          {menu.results !== null && <span role="status" className="sr-only">{t("model.results", { count: menu.results })}</span>}
        </div>
      )}

      <div data-simple-models className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain",
        menu.groups.some((group) => group.body.kind === "models" && group.body.toggle === "less") && "scroll-pt-8 scroll-pb-12")}>
        <div className="flex flex-col gap-0.5 p-1.5">
          {current && (
            <button
              type="button"
              data-menu-row
              data-current-model
              aria-pressed="true"
              title={current.title}
              onClick={(event) => {
                const setUp = current.warning && current.instance && !current.instance.policy && !current.blocked ? current.instance : undefined;
                if (setUp) props.onSetUp(setUp, event.detail === 0);
                else props.onPickCurrent();
              }}
              className={SIMPLE_MENU_ROW}
            >
              <Gutter>
                {current.instance
                  ? <InstanceProviderMark instance={current.instance} size={14} subtle />
                  : <span className="size-3.5 rounded-full bg-ink/[0.08]" aria-hidden="true" />}
              </Gutter>
              <RowLines label={current.label}>
                {current.meta && <span className={cn(SIMPLE_MENU_META, current.warning && "text-warning")}>{current.meta}</span>}
              </RowLines>
              {current.pending && <Loader2 size={14} className="shrink-0 animate-spin text-ink-tertiary" aria-hidden="true" />}
              <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />
            </button>
          )}
          {menu.follow && (
            <button type="button" data-menu-row data-follow-bot-model aria-pressed="false" tabIndex={-1}
              title={props.botModel.disabled && props.botModel.disabledReason ? `${props.botModel.title} · ${props.botModel.disabledReason}` : props.botModel.title}
              aria-label={props.botModel.disabled && props.botModel.disabledReason ? `${t("model.useBotModel", { name: props.bot.name })} · ${props.botModel.title} · ${props.botModel.disabledReason}` : undefined}
              disabled={props.botModel.disabled} onClick={props.onFollowBot} className={SIMPLE_MENU_ROW}>
              <Gutter><BotAvatar bot={props.bot} size={16} state="happy" animated={false} label="" /></Gutter>
              <RowLines label={t("model.useBotModel", { name: props.bot.name })}>
                <span className={SIMPLE_MENU_META}>{props.botModel.label}</span>
                <span className="text-[12px] leading-4 text-ink-secondary">
                  {props.botModel.disabled && props.botModel.disabledReason
                    ? props.botModel.disabledReason
                    : t(props.botModel.resetsNewThreads ? "model.resetScope" : "model.resetThreadScope")}
                </span>
              </RowLines>
            </button>
          )}
          {top && (menu.favorites.length > 0 || menu.groups.length > 0) && <div role="separator" className={MENU_SEPARATOR} />}

          {menu.favorites.length > 0 && (
            <div role="group" aria-labelledby={`${idPrefix}-favorites`} data-model-favorites className="mb-1 flex flex-col gap-0.5">
              <div id={`${idPrefix}-favorites`} className={MENU_LABEL}>
                <Gutter><Star size={14} className="fill-current" aria-hidden="true" /></Gutter>
                <span className="min-w-0 truncate">{t("model.favorites")}</span>
              </div>
              {menu.favorites.map(({ instance, row }) => (
                <MenuModel key={`${instance.instanceId}\n${row.option.id}`} instance={instance} row={row} onPick={props.onPick} />
              ))}
            </div>
          )}

          {menu.groups.map((group, index) => {
            const labelId = `${idPrefix}-group-${index}`;
            const expanded = group.body.kind === "models" && group.body.toggle === "less";
            return (
              <div key={group.instance.instanceId} role="group" aria-labelledby={headings ? labelId : undefined} aria-label={headings ? undefined : group.label}
                data-simple-provider={group.instance.instanceId} className={cn("flex flex-col gap-0.5", index > 0 && "mt-1")}>
                {headings && (
                  <div id={labelId} className={cn(MENU_LABEL, expanded && "sticky top-0 z-[1] -mx-1.5 bg-menu px-3.5")}>
                    <Gutter><InstanceProviderMark instance={group.instance} size={14} subtle /></Gutter>
                    <span className="min-w-0 truncate">{group.label}</span>
                  </div>
                )}
                {group.note && <p className={cn(MENU_NOTE, "pl-8 pt-0")}>{group.note}</p>}
                <GroupBody group={group} props={props} />
              </div>
            );
          })}

          {menu.empty === "loading" && (
            <div role="status" className={cn(MENU_LINE, "text-ink-tertiary")}>
              <Gutter><Loader2 size={14} className="animate-spin" aria-hidden="true" /></Gutter>
              <span className="min-w-0 flex-1 truncate">{t("model.simple.lookingModels")}</span>
            </div>
          )}
          {menu.empty === "none" && <p className={cn(MENU_NOTE, !top && "pt-2")}>{t("model.noProviders")}</p>}
          {menu.results === 0 && <p className={cn(MENU_NOTE, "py-2")}>{t("model.noMatch", { query: menu.query })}</p>}
          {menu.hidden.length > 0 && (
            <div data-model-hidden className="mt-1 flex flex-col gap-0.5">
              <button type="button" data-menu-row data-simple-hidden-toggle aria-expanded={showHidden}
                onClick={() => setShowHidden((shown) => !shown)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}>
                <Gutter><EyeOff size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
                <span className="min-w-0 flex-1 truncate">{t("model.hidden", { count: menu.hidden.length })}</span>
                {showHidden ? <ChevronUp size={16} className={MENU_TRAILING} aria-hidden="true" /> : <ChevronDown size={16} className={MENU_TRAILING} aria-hidden="true" />}
              </button>
              {showHidden && menu.hidden.map(({ instance, row }) => (
                <MenuModel key={`${instance.instanceId}\n${row.option.id}`} instance={instance} row={row} onPick={props.onPick} />
              ))}
            </div>
          )}
        </div>
      </div>

      {(props.thinking || props.onResetVariant || props.onManage) && (
        <div data-simple-effort-band className="flex shrink-0 flex-col gap-0.5 p-1.5 pt-0">
          <div role="separator" className={MENU_SEPARATOR} />
          {props.thinking && (
            <>
              <Thinking thinking={props.thinking} labelId={`${idPrefix}-thinking`} />
              {(props.onResetVariant || props.onManage) && <div role="separator" className={MENU_SEPARATOR} />}
            </>
          )}
          {props.onResetVariant && (
            <button type="button" data-menu-row data-simple-variant-default onClick={props.onResetVariant} className={MENU_ROW}>
              <Gutter />
              <span className="min-w-0 flex-1 truncate">{t("model.variant.session")}</span>
            </button>
          )}
          {props.onManage && (
            <button type="button" data-menu-row data-simple-manage onClick={props.onManage} className={MENU_ROW}>
              <Gutter><Settings size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
              <span className="min-w-0 flex-1 truncate">{t(menu.hiddenSignedOut > 0 ? "model.simple.connectMore" : "model.simple.manage")}</span>
              <Forward />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const PAGE_ROW_LABEL = "w-11 shrink-0 text-ink-secondary";
const PAGE_ROW_VALUE = "min-w-0 flex-1 truncate font-medium";

function PageHead({ title, onPage }: { title: string; onPage: SimpleModelMenuProps["onPage"] }) {
  return (
    <div className="flex shrink-0 items-center gap-1 px-1.5 pt-1.5">
      <button type="button" data-menu-row data-simple-back onClick={(event) => onPage("main", event.detail === 0)}
        className="flex h-7 shrink-0 items-center gap-0.5 rounded-full ps-1 pe-2 text-[13px] leading-[18px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus:bg-ink/[0.06] focus:text-ink">
        <ChevronLeft size={16} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
        {t("model.simple.back")}
      </button>
      <span data-simple-page-title className="min-w-0 truncate text-[13px] font-semibold leading-[18px] text-ink">{title}</span>
    </div>
  );
}

function AiPage(props: SimpleModelMenuProps) {
  const { menu } = props;
  return (
    <>
      <PageHead title={t("model.simple.ai")} onPage={props.onPage} />
      <div data-simple-ais className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="flex flex-col gap-0.5 p-1.5">
          {menu.ais.map((ai) => {
            const setUp = ai.meta !== undefined && !ai.instance.policy;
            return (
              <button key={ai.instance.instanceId} type="button" data-menu-row data-simple-ai={ai.instance.instanceId} data-simple-set-up={setUp || undefined}
                aria-pressed={ai.current} disabled={Boolean(ai.instance.policy)} tabIndex={-1}
                title={setUp ? t("model.simple.needsSetup", { name: ai.label })
                  : ai.instance.policy ? t(ai.instance.policy.team ? "policy.teamModelBlocked" : "policy.modelBlocked", { organization: ai.instance.policy.organizationName }) : undefined}
                onClick={(event) => {
                  if (ai.pick === undefined) props.onSetUp(ai.instance, event.detail === 0);
                  else if (ai.current) props.onPage("main", event.detail === 0);
                  else props.onPick(ai.instance, ai.pick);
                }}
                className={SIMPLE_MENU_ROW}>
                <Gutter><InstanceProviderMark instance={ai.instance} size={14} subtle /></Gutter>
                <span className="min-w-0 flex-1 truncate">{ai.label}</span>
                {ai.meta
                  ? <span className={cn(SIMPLE_MENU_META, "max-w-[55%] shrink-0 text-warning")}>{ai.meta}</span>
                  : <UsageGauges engine={ai.instance.instanceId} model={ai.current ? menu.current?.model : ai.pick} />}
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {ai.current ? <Check size={14} className="text-ink" aria-hidden="true" /> : setUp && <Forward />}
                </span>
              </button>
            );
          })}
          {menu.empty === "loading" && (
            <div role="status" className={cn(MENU_LINE, "text-ink-tertiary")}>
              <Gutter><Loader2 size={14} className="animate-spin" aria-hidden="true" /></Gutter>
              <span className="min-w-0 flex-1 truncate">{t("model.simple.lookingModels")}</span>
            </div>
          )}
          {menu.empty === "none" && <p className={MENU_NOTE}>{t("model.noProviders")}</p>}
        </div>
      </div>
      {props.onManage && (
        <div className="flex shrink-0 flex-col gap-0.5 p-1.5 pt-0">
          <div role="separator" className={MENU_SEPARATOR} />
          <button type="button" data-menu-row data-simple-manage tabIndex={-1} onClick={props.onManage} className={MENU_ROW}>
            <Gutter><Settings size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
            <span className="min-w-0 flex-1 truncate">{t(props.menu.hiddenSignedOut > 0 ? "model.simple.connectMore" : "model.simple.manage")}</span>
            <Forward />
          </button>
        </div>
      )}
    </>
  );
}

function ModelPage(props: SimpleModelMenuProps) {
  const { menu } = props;
  const ai = menu.ais.find((entry) => entry.current);
  const groups = menu.groups.filter((group) => group.instance === ai?.instance);
  const results = menu.results === null ? null : groups.reduce((sum, group) => sum + (group.body.kind === "models" ? group.body.rows.length : 0), 0);
  return (
    <>
      <PageHead title={ai ? t("model.simple.modelsOf", { name: ai.label }) : t("model.simple.model")} onPage={props.onPage} />
      <SimpleModelList {...props} menu={{ ...menu, groups, favorites: [], hidden: menu.hidden.filter(({ instance }) => instance === ai?.instance), results, empty: null }} headings={false} thinking={null} onResetVariant={undefined} onManage={undefined} />
    </>
  );
}

export function SimpleModelMenu(props: SimpleModelMenuProps) {
  const { menu, idPrefix } = props;
  const current = menu.current;
  const ai = menu.ais.find((entry) => entry.current);
  const modelWarning = current?.warning && !ai?.meta ? current.meta : undefined;
  return (
    <div data-simple-model-menu data-simple-page={props.page} className="flex min-h-0 flex-1 flex-col">
      {props.page === "ai" ? <AiPage {...props} /> : props.page === "model" ? <ModelPage {...props} /> : (
        <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5">
          <button type="button" data-menu-row data-simple-go="ai" onClick={(event) => props.onPage("ai", event.detail === 0)} className={SIMPLE_MENU_ROW}>
            <Gutter>
              {current?.instance
                ? <InstanceProviderMark instance={current.instance} size={14} subtle />
                : <span className="size-3.5 rounded-full bg-ink/[0.08]" aria-hidden="true" />}
            </Gutter>
            <span className={PAGE_ROW_LABEL}>{t("model.simple.ai")}</span>
            <span className={PAGE_ROW_VALUE}>{ai?.label ?? current?.instance?.displayName ?? t("model.simple.unavailable")}</span>
            {ai?.meta
              ? <span data-simple-ai-warning className={cn(SIMPLE_MENU_META, "max-w-[45%] shrink-0 text-warning")}>{ai.meta}</span>
              : <UsageGauges engine={ai?.instance.instanceId} model={current?.model} />}
            <Forward />
          </button>
          {!ai?.meta && <UsageAtLimit engine={ai?.instance.instanceId} />}
          <button type="button" data-menu-row data-simple-go="model" tabIndex={-1} title={current?.title} onClick={(event) => props.onPage("model", event.detail === 0)} className={SIMPLE_MENU_ROW}>
            <Gutter><Sparkles size={16} className={MENU_ICON} aria-hidden="true" /></Gutter>
            <span className={PAGE_ROW_LABEL}>{t("model.simple.model")}</span>
            <span className={PAGE_ROW_VALUE}>{current ? nameBesideMark(current.instance, current.label) : ""}</span>
            {modelWarning && <span data-simple-model-warning className={cn(SIMPLE_MENU_META, "max-w-[45%] shrink-0 text-warning")}>{modelWarning}</span>}
            {current?.pending && <Loader2 size={14} className="shrink-0 animate-spin text-ink-tertiary" aria-hidden="true" />}
            <Forward />
          </button>
          {(props.thinking || props.onResetVariant) && (
            <div data-simple-effort-band className="flex shrink-0 flex-col gap-0.5">
              <div role="separator" className={MENU_SEPARATOR} />
              {props.thinking && <Thinking thinking={props.thinking} labelId={`${idPrefix}-thinking`} />}
              {props.onResetVariant && (
                <button type="button" data-menu-row data-simple-variant-default tabIndex={-1} onClick={props.onResetVariant} className={MENU_ROW}>
                  <Gutter />
                  <span className="min-w-0 flex-1 truncate">{t("model.variant.session")}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
