import { t } from "@/lib/i18n";

export const goals = ["business", "app", "life", "money"] as const;
export type Goal = typeof goals[number];

export function goalTeam(goal: Goal) {
  const pairs = {
    business: [["Pip", "green", "cursor"], ["Scout", "blue", "squircle"]],
    app: [["Pixel", "purple", "hexagon"], ["Byte", "orange", "blob"]],
    life: [["Sunny", "yellow", "star"], ["Cleo", "pink", "drop"]],
    money: [["Finn", "teal", "circle"], ["Dot", "coral", "shield"]],
  } as const;
  return pairs[goal].map(([name, color, body], index) => ({
    name, color, body, role: t(`onboarding.goals.${goal}.${index ? "second" : "first"}`),
  }));
}
