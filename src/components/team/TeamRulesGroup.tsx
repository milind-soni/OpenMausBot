import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";
import { sameJson } from "@/state/same-json";
import { useStoreSelector } from "@/state/store-select";
import { TEAM_RULES_PATH, type TeamRule, type TeamRules, type TeamRuleValue } from "../../../shared/team-rules";
import { useEveryBotRules } from "../EveryBotRules";
import { Switch } from "../SettingsPrimitives";
import { FIELD } from "./look";
import { Sheet } from "./Sheet";
import { FailedLine, failureOf, OpensRow, PageRow, type Failure } from "./TeamPageRow";

const RULES: ReadonlyArray<readonly [TeamRule, LocaleKey]> = [["makeBots", "teamHome.rules.makeBots"], ["shareWithEveryone", "teamHome.rules.shareWithEveryone"], ["connectApps", "teamHome.rules.connectApps"]];

const SWITCH = "h-5 w-8 [&>span]:start-0.5 [&>span]:top-0.5 [&>span]:size-4 aria-checked:[&>span]:start-3.5 before:absolute before:-inset-x-2 before:-inset-y-3";

export function MemberRules() {
  const rules = useStoreSelector((state) => state.config?.teamRules, sameJson);
  const [mine, setMine] = useState<Partial<TeamRules>>({});
  const [opened, setOpened] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  useEffect(() => setMine({}), [rules]);
  if (!rules) return null;
  const change = (rule: TeamRule, who: TeamRuleValue) => {
    setFailure(null);
    setMine((before) => ({ ...before, [rule]: who }));
    void api(TEAM_RULES_PATH, { method: "PUT", body: JSON.stringify({ [rule]: who }) }).catch((cause) => {
      setMine(({ [rule]: _refused, ...rest }) => rest);
      setFailure(failureOf(cause, t("share.failed"), () => change(rule, who)));
    });
  };
  return (
    <div data-team-part="rules">
      <OpensRow name={t("teamHome.rules")} data-team-rules="" open={opened} onPress={() => setOpened(!opened)} />
      {opened && <div className="mb-4">
        {RULES.map(([rule, name]) => {
          const open = (mine[rule] ?? rules[rule]) === "everyone";
          return <PageRow key={rule} name={t(name)} data-team-rule={rule}
            end={<Switch checked={open} aria-label={t(name)} onClick={() => change(rule, open ? "admins" : "everyone")} className={SWITCH} />} />;
        })}
      </div>}
      <FailedLine failure={failure} className="my-2" />
    </div>
  );
}

export function EveryBotRow() {
  const everyBot = useEveryBotRules();
  const [writing, setWriting] = useState(false);
  if (!everyBot) return null;
  return (
    <>
      <PageRow name={t("teamHome.everyBot")} line={everyBot.value.split("\n").find((line) => line.trim())?.trim()} data-team-every-bot="" onPress={() => setWriting(true)} />
      {writing && <EveryBotSheet rules={everyBot} onClose={() => setWriting(false)} />}
    </>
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
