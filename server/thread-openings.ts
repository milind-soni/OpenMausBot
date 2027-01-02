const limit = 5;

type Turn = {
  botId: string;
  openedThreads: number;
  teammateOpenings?: Map<string, number>;
};

function count(turn: Turn, botId: string) {
  return botId === turn.botId ? turn.openedThreads : turn.teammateOpenings?.get(botId) ?? 0;
}

export function openingRefusal(turn: Turn, botId: string) {
  if (count(turn, botId) < limit) return;
  return botId === turn.botId
    ? `You have already opened ${limit} threads this turn, which is the limit. Do not retry — finish your turn and tell the person which threads you still wanted to open, so they can open them or ask you again.`
    : `You have already opened ${limit} threads on this teammate this turn. Do not retry on this teammate. You can still send work to other teammates.`;
}

export function recordOpening(turn: Turn, botId: string) {
  if (botId === turn.botId) turn.openedThreads += 1;
  else (turn.teammateOpenings ??= new Map()).set(botId, count(turn, botId) + 1);
}
