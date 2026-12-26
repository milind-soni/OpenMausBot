import { useTeamWorkKeeper } from "@/components/team/work-store";

/** Keeps the team's work as the sidebar does, for a test that draws no sidebar. */
export function WorkKeeper(): null {
  useTeamWorkKeeper();
  return null;
}
