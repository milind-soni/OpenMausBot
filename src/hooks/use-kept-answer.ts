import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { Message } from "@/state/store";
import { keepAnswer, keptAnswer, takesAnswer, type AnswerPart } from "@/lib/kept-answers";

/** State for what a person is filling in on a question card: in this window it is there again when they come back from
 * another chat, as long as the card takes it. `keepable` leaves out what must not outlive the card on screen. */
export function useKeptAnswer<T>(threadId: string, card: Message["card"], part: AnswerPart, empty: T, keepable: (value: T) => T): [T, (next: SetStateAction<T>) => void] {
  const requestId = card?.requestId;
  const takes = Boolean(card && takesAnswer(card, part));
  const spot = `${threadId}\n${requestId}\n${part}`;
  const recall = () => ({ spot, value: (requestId && takes ? keptAnswer({ threadId, requestId, part }) as T | undefined : undefined) ?? empty });
  const [held, setHeld] = useState(recall);
  const shown = held.spot === spot ? held : recall();
  if (shown !== held) setHeld(shown);
  const { value } = shown;
  const keep = useRef(keepable);
  keep.current = keepable;
  useEffect(() => {
    if (requestId) keepAnswer({ threadId, requestId, part }, takes && value !== empty ? keep.current(value) : undefined);
  }, [threadId, requestId, part, takes, value, empty]);
  const set = useCallback((next: SetStateAction<T>) => setHeld((now) => ({
    spot: now.spot,
    value: typeof next === "function" ? (next as (value: T) => T)(now.value) : next,
  })), []);
  return [value, set];
}
