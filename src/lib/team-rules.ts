import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { ruleAllows, type TeamRule } from "../../shared/team-rules";

/** Whether this person may do what one of their team's rules is about. The server decides; this only keeps a screen from
 * offering what it would refuse. */
export function useTeamRule(rule: TeamRule): boolean {
  const rules = useStoreSelector((state) => state.config?.teamRules);
  return ruleAllows(rules, rule, useTeamPeople()?.admin === true);
}
