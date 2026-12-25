import { useEffect, useId, useRef, useState } from "react";
import { Lock, Pencil, Users, type LucideIcon } from "lucide-react";

import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { colorSwatch, MAUS_COLOR_LABEL, MAUS_COLOR_NAMES, type MausColor } from "@/lib/mascot";
import { inColor, suggestedColor, type NewBotAnswer, type NewBotAudience, type NewBotLook } from "@/lib/new-bot";
import { imeComposing } from "@/lib/send-key";
import { useTeamRule } from "@/lib/team-rules";
import { useStoreSelector } from "@/state/store-select";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { BotAvatar } from "../Avatar";
import { Sheet } from "./Sheet";
import { FIELD, FIELD_LABEL } from "./look";

const SWATCHES_A_ROW = 6;
const STEP: Partial<Record<string, number>> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: SWATCHES_A_ROW, ArrowUp: -SWATCHES_A_ROW };

/** The bot's face, which opens the colours it can wear. */
function Face({ look, onColor }: { look: NewBotLook; onColor: (color: MausColor) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), swatches = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); button.current?.focus(); };
  usePopoverDismiss(open, root, () => setOpen(false));
  useEffect(() => {
    if (open) (swatches.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? swatches.current?.querySelector("button"))?.focus();
  }, [open]);
  return (
    <div ref={root} className="relative mt-2 flex justify-center">
      <button ref={button} type="button" aria-label={t("newBot.kind.look")} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
        className="relative flex size-[60px] items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus">
        <BotAvatar bot={{ mascotMaterial: "matte", ...look, color: look.color ?? "green" }} size={73} label="" animated={false} />
        <span aria-hidden="true" className="absolute bottom-0.5 -end-3.5 flex size-6 items-center justify-center rounded-full bg-raised-hover text-ink-secondary"><Pencil size={14} strokeWidth={1.75} /></span>
      </button>
      {open && (
        <div role="dialog" aria-label={t("newBot.kind.look")} className="popover-surface absolute top-full z-10 mt-2 rounded-xl border border-hairline/50 p-3"
          onKeyDown={(event) => { if (event.key === "Escape" && !imeComposing(event.nativeEvent)) { event.preventDefault(); close(); } }}
          onBlur={(event) => { if (event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget)) setOpen(false); }}>
          <div ref={swatches} role="radiogroup" aria-label={t("newBot.kind.look")} className="grid grid-cols-6 gap-2">
            {MAUS_COLOR_NAMES.map((color, index) => (
              <button key={color} type="button" role="radio" aria-checked={look.color === color} aria-label={t(MAUS_COLOR_LABEL[color])} data-color={color}
                tabIndex={color === (look.color ?? MAUS_COLOR_NAMES[0]) ? 0 : -1}
                onClick={() => { onColor(color); close(); }}
                onKeyDown={(event) => {
                  const step = STEP[event.key];
                  if (!step) return;
                  event.preventDefault();
                  const next = MAUS_COLOR_NAMES[(index + step + MAUS_COLOR_NAMES.length) % MAUS_COLOR_NAMES.length]!;
                  onColor(next);
                  swatches.current?.querySelector<HTMLElement>(`[data-color="${next}"]`)?.focus();
                }}
                className="group/swatch flex size-7 items-center justify-center rounded-full outline-none touch:size-10">
                <span aria-hidden="true" style={{ background: colorSwatch(color) }}
                  className={cn("size-6 rounded-full ring-offset-2 ring-offset-menu group-focus-visible/swatch:ring-2 group-focus-visible/swatch:ring-focus touch:size-7", look.color === color && "ring-2 ring-ink")} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** One of the two answers to "How will you use it?". */
function Card({ Icon, title, line, chosen, onChoose }: { Icon: LucideIcon; title: string; line: string; chosen: boolean; onChoose: () => void }) {
  const lineId = useId();
  return (
    <label className={cn("relative flex cursor-pointer flex-col rounded-xl border-[1.25px] px-3 pb-2.5 pt-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
      chosen ? "border-ink bg-panel" : "border-ink/10 hover:border-ink/25")}>
      <input type="radio" name="new-bot-kind" checked={chosen} onChange={onChoose} aria-label={title} aria-describedby={lineId} className="sr-only" />
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" className={chosen ? "text-ink" : "text-ink-secondary"} />
      <span className={cn("mt-2 text-[15px] leading-5", chosen ? "text-ink" : "text-ink-secondary")}>{title}</span>
      <span id={lineId} className={cn("text-pretty break-words text-[13px] leading-4", chosen ? "text-ink-secondary" : "text-ink-tertiary")}>{line}</span>
    </label>
  );
}

/** Create a bot: its face, its name, and whether it is one person's or the team's. It stays open, busy, until the bot is
 * made, and a failure is said here. */
export function CreateBotDialog({ department, look, onAnswer, onClose }: {
  department: string | undefined;
  look?: NewBotLook;
  onAnswer: (answer: NewBotAnswer | null) => void;
  onClose: () => void;
}) {
  const bots = useStoreSelector((state) => state.bots);
  const team = useStoreSelector((state) => state.config?.team?.name);
  const opens = useTeamRule("shareWithEveryone");
  const [name, setName] = useState("");
  const [color, setColor] = useState<MausColor | undefined>(() => (look?.color || look?.avatarUrl || look?.mascotBodyColor ? undefined : suggestedColor(bots)));
  const [audience, setAudience] = useState<NewBotAudience>(department && opens ? "department" : "me");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null), open = useRef(true), answer = useRef(onAnswer);
  useEffect(() => {
    open.current = true;
    input.current?.focus();
    return () => { open.current = false; };
  }, []);

  const cancel = () => { answer.current(null); onClose(); };
  const create = () => {
    setBusy(true);
    setProblem(null);
    answer.current({ name: name.trim(), audience, ...(color ? { color } : {}), dialog: {
      close: () => { const watched = open.current; onClose(); return watched; },
      retry: (failure) => open.current ? new Promise((resolve) => { answer.current = resolve; setBusy(false); setProblem(failure); }) : null,
    } });
  };
  const teammate: NewBotAudience = department ? "department" : "everyone";
  return (
    <Sheet title={t("newBot.kind.title")} onClose={cancel} data={{ "data-create-bot": "" }}
      action={{ label: t(busy ? "newBot.kind.creating" : "newBot.kind.create"), disabled: busy || !name.trim(), onPress: create }}>
      <Face look={color ? inColor(look ?? {}, color) : look ?? {}} onColor={setColor} />
      <label className="mt-[5px] block">
        <span className={cn(FIELD_LABEL, "block")}>{t("botSettings.simple.name")}</span>
        <input ref={input} value={name} maxLength={BOT_PROFILE_LIMITS.name} placeholder={t("newBot.kind.namePlaceholder")} autoComplete="off"
          onChange={(event) => setName(event.target.value)} className={cn(FIELD, "mt-1")} />
      </label>
      {opens && <div role="radiogroup" aria-labelledby="new-bot-kind" className="@container mt-4">
        <p id="new-bot-kind" className={FIELD_LABEL}>{t("newBot.kind.question")}</p>
        <div className="mt-1.5 grid gap-3 @min-[340px]:grid-cols-2">
          <Card Icon={Lock} title={t("newBot.kind.personal")} line={t("newBot.kind.personalLine")} chosen={audience === "me"} onChoose={() => setAudience("me")} />
          <Card Icon={Users} title={t("newBot.kind.teammate")} line={t("newBot.kind.teammateLine", { group: department ?? team ?? "" })} chosen={audience === teammate} onChoose={() => setAudience(teammate)} />
        </div>
      </div>}
      {(problem || opens) && <p role={problem ? "alert" : undefined} className={cn("-mb-2.5 mt-3.5 break-words text-center text-[13px] leading-5", problem ? "text-danger" : "text-ink-tertiary")}>{problem ?? t("newBot.kind.later")}</p>}
    </Sheet>
  );
}
