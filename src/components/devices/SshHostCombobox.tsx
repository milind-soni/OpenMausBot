import { useId, useMemo, useRef, useState } from "react";
import { Check, Search } from "lucide-react";
import type { SshHost } from "../../../shared/server-setup.ts";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SETTINGS_INPUT } from "../SettingsPrimitives";

export const OTHER_SSH_HOST = "\u0000other";

const subtitleOf = (host: SshHost): string | null =>
  host.hostname ? `${host.user ? `${host.user}@` : ""}${host.hostname}${host.port !== 22 ? `:${host.port}` : ""}` : null;

/**
 * Searchable SSH machine picker: lists `~/.ssh/config` aliases with live filtering and keyboard navigation,
 * plus direct `user@address` entry when typing a machine not in SSH config.
 */
export function SshHostCombobox({
  hosts,
  chosen,
  onChoose,
  typed,
  onType,
  disabled,
}: {
  hosts: SshHost[] | null;
  chosen: string;
  onChoose: (name: string) => void;
  typed: string;
  onType: (value: string) => void;
  disabled: boolean;
}) {
  const labelId = useId();
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const rows = hosts ?? [];
  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!trimmed) return rows;
    return rows.filter((host) => {
      const sub = subtitleOf(host)?.toLowerCase() ?? "";
      return host.name.toLowerCase().includes(trimmed) || sub.includes(trimmed);
    });
  }, [rows, trimmed]);

  const typing = !rows.length || chosen === OTHER_SSH_HOST;
  const pick = (name: string) => {
    onChoose(name);
    if (name === OTHER_SSH_HOST) window.setTimeout(() => field.current?.focus(), 0);
  };

  const options = [
    ...filtered.map((host) => ({ key: host.name, title: host.name, sub: subtitleOf(host) })),
    { key: OTHER_SSH_HOST, title: t("serverSetup.anotherMachine"), sub: null },
  ];

  const move = (event: React.KeyboardEvent, index: number) => {
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const at = (next + options.length) % options.length;
    pick(options[at]!.key);
    (event.currentTarget.parentElement?.children[at] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-[13px] font-medium leading-[18px] text-ink">
        {t("serverSetup.machine")}
      </span>
      {rows.length > 3 && (
        <div className="relative flex items-center">
          <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-2.5 text-ink-tertiary" />
          <input
            type="text"
            data-setup-host-search=""
            value={query}
            disabled={disabled}
            onChange={(event) => {
              const next = event.target.value;
              setQuery(next);
              const q = next.trim().toLowerCase();
              if (!q) return;
              const match = rows.find((host) => host.name.toLowerCase().includes(q) || (subtitleOf(host)?.toLowerCase() ?? "").includes(q));
              if (match) onChoose(match.name);
              else {
                onChoose(OTHER_SSH_HOST);
                onType(next.trim());
              }
            }}
            placeholder={t("devicesPage.addFlow.sshSearchPlaceholder")}
            aria-label={t("devicesPage.addFlow.sshSearchPlaceholder")}
            dir="ltr"
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            className={cn(SETTINGS_INPUT, "ps-8")}
          />
        </div>
      )}
      {rows.length > 0 && (
        <div role="radiogroup" aria-labelledby={labelId} data-setup-hosts="" className="-mx-2 flex max-h-56 flex-col overflow-y-auto">
          {options.map((row, index) => {
            const on = chosen === row.key;
            return (
              <button
                key={row.key}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on || (!chosen && index === 0) ? 0 : -1}
                disabled={disabled}
                data-setup-host={row.key === OTHER_SSH_HOST ? "other" : row.key}
                onClick={() => pick(row.key)}
                onKeyDown={(event) => move(event, index)}
                className={cn(
                  "flex min-h-9 w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-start transition-colors duration-[120ms] motion-reduce:transition-none hover:bg-ink/[0.06] disabled:cursor-default disabled:opacity-50",
                  on && "bg-ink/[0.06]",
                )}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] font-medium leading-[18px] text-ink" title={row.title}>
                    {row.title}
                  </span>
                  {row.sub && (
                    <span className="truncate font-mono text-[12px] leading-4 text-ink-tertiary" dir="ltr">
                      {row.sub}
                    </span>
                  )}
                </span>
                {on && <Check size={16} aria-hidden="true" className="shrink-0 text-accent-text" />}
              </button>
            );
          })}
          {trimmed && filtered.length === 0 && (
            <p className="px-2 py-1.5 text-[12px] leading-4 text-ink-tertiary">
              {t("devicesPage.addFlow.sshNoMatch", { query: query.trim() })}
            </p>
          )}
        </div>
      )}
      {typing && (
        <input
          ref={field}
          data-setup-address=""
          value={typed}
          disabled={disabled}
          onChange={(event) => onType(event.target.value)}
          aria-label={t("serverSetup.address")}
          placeholder={t("serverSetup.addressPlaceholder")}
          dir="ltr"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          className={SETTINGS_INPUT}
        />
      )}
      {hosts !== null && rows.length === 0 && (
        <span className="text-[12px] leading-4 text-ink-secondary">{t("serverSetup.addressHint")}</span>
      )}
    </div>
  );
}
