import { useMemo, useSyncExternalStore } from "react";

import type { MausColor } from "./mascot";
import { subscribeTheme, wornTheme } from "./theme/runtime";
import { useColorUserBubbles } from "./user-bubble-preference";
import { userBubbleStyle } from "./user-bubble-tone";

const hasWornTheme = () => wornTheme() !== null;

export function useUserBubbleStyle(color: MausColor, flat: boolean): ReturnType<typeof userBubbleStyle> | undefined {
  const enabled = useColorUserBubbles();
  const themed = useSyncExternalStore(subscribeTheme, hasWornTheme, hasWornTheme);
  return useMemo(() => enabled && !themed ? userBubbleStyle(color, { flat }) : undefined, [enabled, themed, color, flat]);
}
