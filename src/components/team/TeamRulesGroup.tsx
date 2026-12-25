import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useEveryBotRules } from "../EveryBotRules";
import { Switch } from "../SettingsPrimitives";
import { FIELD } from "./look";
import { Sheet } from "./Sheet";
import { FailedLine, failureOf, PageGroup, PageRow, type Failure } from "./TeamPageRow";

const RULES = [["makeBots", "teamHome.rules.makeBots"], ["shareWithEveryone", "teamHome.rules.shareWithEveryone"], ["connectApps", "teamHome.rules.connectApps"]] as const satisfies ReadonlyArray<readonly [string, LocaleKey]>;
type Rule = (typeof RULES)[number][0];
type Who = "everyone" | "admins";
type Rules = Record<Rule, Who>;

/** The team's rules as the page's config carries them; null from a server that has none. */
function rulesOf(config: unknown): Rules | null {
  const rules = (config as { teamRules?: Partial<Record<Rule, unknown>> } | null)?.teamRules;
  if (!rules || typeof rules !== "object") return null;
  return Object.fromEntries(RULES.map(([rule]) => [rule, rules[rule] === "admins" ? "admins" : "everyone"])) as Rules;
}

const SWITCH = "h-5 w-8 [&>span]:start-0.5 [&>span]:top-0.5 [&>span]:size-4 aria-checked:[&>span]:start-3.5 before:absolute before:-inset-x-2 before:-inset-y-3";

/** What members may do, and what every bot of the team follows. */
export function TeamRulesGroup() {
  const rules = useStoreSelector((state) => rulesOf(state.config), (a, b) => JSON.stringify(a) === JSON.stringify(b));
  const [mine, setMine] = useState<Partial<Rules>>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const everyBot = useEveryBotRules();
  const [writing, setWriting] = useState(false);
  useEffect(() => setMine({}), [rules]);
  if (!rules && !everyBot) return null;
  const change = (rule: Rule, who: Who) => {
    setFailure(null);
    setMine((before) => ({ ...before, [rule]: who }));
    void api("/api/team/rules", { method: "PUT", body: JSON.stringify({ [rule]: who }) }).catch((cause) => {
      setMine(({ [rule]: _refused, ...rest }) => rest);
      setFailure(failureOf(cause, t("share.failed"), () => change(rule, who)));
    });
  };
  const firstLine = everyBot?.value.split("\n").find((line) => line.trim())?.trim();
  return (
    <PageGroup label={t("teamHome.rules")} data-team-part="rules">
      {rules && RULES.map(([rule, name]) => {
        const open = (mine[rule] ?? rules[rule]) === "everyone";
        return <PageRow key={rule} name={t(name)} data-team-rule={rule}
          end={<Switch checked={open} aria-label={t(name)} onClick={() => change(rule, open ? "admins" : "everyone")} className={SWITCH} />} />;
      })}
      <FailedLine failure={failure} className="my-2" />
      {everyBot && <PageRow name={t("teamHome.everyBot")} line={firstLine} data-team-every-bot="" onPress={() => setWriting(true)} />}
      {everyBot && writing && <EveryBotSheet rules={everyBot} onClose={() => setWriting(false)} />}
    </PageGroup>
  );
}

function EveryBotSheet({ rules: { value, status, edit, flush }, onClose }: { rules: NonNullable<ReturnType<typeof useEveryBotRules>>; onClose: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  const close = () => { void flush(); onClose(); };
  return (
    <Sheet title={t("teamHome.everyBot")} onClose={close} data={{ "data-team-every-bot-sheet": "" }}>
      <textarea ref={field} dir="auto" value={value} rows={9} maxLength={24_000} aria-label={t("teamHome.everyBot")} placeholder={t("teamHome.everyBot.example")}
        onChange={(event) => edit(event.target.value)} onBlur={() => void flush()} className={`${FIELD} block h-auto resize-none py-2 touch:h-auto`} />
      <FailedLine failure={status === "error" ? { text: t("share.failed"), again: () => void flush() } : null} className="mt-3" />
    </Sheet>
  );
}
