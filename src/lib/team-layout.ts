import type { ConfigStatus } from "@/state/config-status";
import { teamLayoutEnabled } from "./feature-flags";
import { readAdvancedMode } from "./interface-mode";

/** Whether this page wears a team's own layout: on a team's Cloud, in Simple mode, while the team keeps it on. */
export const teamShell = (config: Pick<ConfigStatus, "team" | "features"> | null | undefined, advanced = readAdvancedMode()): boolean =>
  !advanced && Boolean(config?.team) && teamLayoutEnabled(config);
