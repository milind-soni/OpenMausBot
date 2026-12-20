import { Fragment, type RefObject } from "react";
import { BookOpen, GitFork, MessageCircleQuestion, MessageSquare, Sparkles, Target, Terminal } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { ComposerSlashCommand } from "@/lib/composer-commands";
import type { MenuMotion } from "./MenuMotion";
import { MENU_LABEL } from "./menu-recipe";

/** The composer's / list: built-in commands, bot skills, and active AI commands. */
export function SlashCommandMenu({ listRef, motion, commands, highlight, sessionLabel, onPick, onHighlight }: {
  listRef: RefObject<HTMLDivElement | null>;
  motion: MenuMotion;
  commands: ComposerSlashCommand[];
  highlight: number;
  sessionLabel?: string;
  onPick: (command: ComposerSlashCommand) => void;
  onHighlight: (index: number) => void;
}) {
  if (!motion.shown) return null;
  const multiSection = new Set(commands.map((command) => command.kind)).size > 1;
  const sectionTitle = (kind: ComposerSlashCommand["kind"]) =>
    kind === "command"
      ? t("composer.commands.title")
      : kind === "skill"
        ? t("composer.commands.skills")
        : (sessionLabel?.trim() || t("composer.commands.ai"));
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t("composer.commands.aria")}
      className={cn(
        "absolute bottom-full start-2 z-20 mb-2 max-h-80 w-80 max-w-[calc(100%-1rem)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg",
        multiSection && "py-1",
        motion.className,
      )}
      {...motion.exitProps}
    >
      {!multiSection && (
        <div role="presentation" className="border-b border-hairline/20 px-3 py-2 text-[12px] font-medium text-ink-secondary">
          {sectionTitle(commands[0]?.kind ?? "command")}
        </div>
      )}
      {commands.map((command, index) => {
        const startsSection = multiSection && (index === 0 || commands[index - 1]!.kind !== command.kind);
        return (
          <Fragment key={`${command.kind}:${command.id}`}>
            {startsSection && (
              <>
                {index > 0 && <div role="presentation" className="mx-3 my-1 h-px bg-hairline/20" />}
                <div role="presentation" data-command-section={command.kind} className={cn(MENU_LABEL, "px-3")}>
                  {sectionTitle(command.kind)}
                </div>
              </>
            )}
            <button
              data-command-index={index}
              type="button"
              role="option"
              aria-selected={index === highlight}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(command)}
              onMouseEnter={() => onHighlight(index)}
              className={cn(
                "flex w-full items-center gap-3 px-3 py-2.5 text-start",
                index === highlight ? "bg-raised-hover" : "",
              )}
            >
              <span
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-lg",
                  command.kind === "session" ? "bg-ink/[0.06] text-ink-secondary" : "bg-accent/10 text-accent",
                )}
              >
                {command.kind === "skill" ? (
                  <Sparkles size={15} aria-hidden="true" />
                ) : command.kind === "session" ? (
                  <Terminal size={15} aria-hidden="true" />
                ) : command.id === "goal" ? (
                  <Target size={15} aria-hidden="true" />
                ) : command.id === "fork" ? (
                  <GitFork size={15} aria-hidden="true" />
                ) : command.id === "btw" ? (
                  <MessageCircleQuestion size={15} aria-hidden="true" />
                ) : command.id === "chat" ? (
                  <MessageSquare size={15} aria-hidden="true" />
                ) : (
                  <BookOpen size={15} aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "truncate text-[14px] font-medium",
                      command.kind === "session" ? "text-ink" : "text-accent",
                      command.kind === "session" && command.hint && "max-w-[65%] shrink-0",
                    )}
                  >
                    {command.label}
                  </span>
                  {command.kind === "skill" && (
                    <span className="shrink-0 rounded-full bg-accent/10 px-1.5 text-[11px] font-medium leading-4 text-accent">
                      {t("composer.command.skillTag")}
                    </span>
                  )}
                  {command.kind === "session" && command.hint && (
                    <span dir="auto" className="min-w-0 flex-1 truncate text-[12px] text-ink-tertiary">{command.hint}</span>
                  )}
                </span>
                {command.description && (
                  <span dir="auto" className="block truncate text-xs text-ink-secondary">
                    {command.description}
                  </span>
                )}
              </span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}
