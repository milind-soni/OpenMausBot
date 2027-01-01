import { blankCode } from "../shared/skill-command.ts";

const CONTINUOUS = /\b(?:keep (?:going|looking|scanning|searching|researching|working)|do(?:n't| not) stop|(?:continue|work|scan|search|research) (?:continuously|until|without (?:asking|waiting|my intervention)))\b/i;
const BATCH = /\b(?:batch(?:es)?|phrases?|keywords?|scanning|research|leads?)\b/i;
const PAUSE = /\b(?:stop(?:ped|ping)?|pause[ds]?|blocked|failed|denied|refused|approval|permission|confirm(?:ation)?|waiting|awaiting|budget (?:floor|exhausted)|limit (?:hit|reached)|out of (?:credits|funds)|all (?:done|complete|batches)|final (?:report|results?|summary)|no (?:more|remaining))\b|[?？]/i;

export function wantsBatches(input: string): boolean {
  const request = blankCode(input.slice(0, 4000)).replaceAll("’", "'").replace(/^\s*>.*$/gm, "").replace(/"[^"]*"|“[^”]*”/g, "");
  return CONTINUOUS.test(request) && BATCH.test(request) &&
    !/\b(?:don't|do not|never|should (?:we|i)|shouldn't|cannot|can't)\s+(?:keep|continue|work|scan|search)\b|\b(?:only one batch|one batch only|pause after|stop after (?:one|this|the first) batch)\b/i.test(request);
}

export const BATCH_NOTE = "Work through the requested batches. A batch summary is progress. Continue within the existing scope and limits, even after a batch with zero matches. Check prior results before retrying. Stop at completion, a stop condition, a blocker, or a required decision. Report completed and remaining work, and the reason for stopping.";

export function roomBatchHandoff(request: string, memberIds: string[], turnsPerMember?: number) {
  if (memberIds.length !== 2 || turnsPerMember !== undefined || !wantsBatches(request)) return undefined;
  const seen = new Set<string>();
  const noMentions = /\b(?:no|without|avoid|do not|don['’]t)\b[^.!?\n]{0,160}(?:@\s*mentions?\b|\bmention(?:s|ing)?\b)/i.test(request);
  const route = noMentions ? "Do not add @mentions. Follow the requested reply format exactly."
    : "When the other member has the next step, address them by @name with the concrete next action if the requested format permits it. Do not mention them just to acknowledge or summarize.";
  return {
    note: "\n\n" + BATCH_NOTE + " " + route,
    next(reply: string, other: string, spoken: Set<string>): boolean {
      if (!memberIds.includes(other) || !spoken.has(other) || seen.size >= 2 || reply.length > 4000 || PAUSE.test(reply) || /[@\x60]|^\s*>/m.test(reply)) return false;
      const next = /(?:^|\n)\s*(?:\*\*)?next batch(?:\*\*)?:(?:\*\*)?\s*(?:[-*•]\s*)?((?:keep (?:scanning|searching)|scan|search|review|check|process|research)\s+[^\n]{3,200})/i.exec(reply);
      if (!next) return false;
      const action = next[1]!.toLowerCase().trim().replace(/\s+/g, " ");
      if (seen.has(action)) return false;
      seen.add(action);
      return true;
    },
  };
}

export function announcedToolStep(text: string, guidance?: string): boolean {
  const reply = text.trim().replaceAll("’", "'");
  if (!reply || reply.length > 4000 || PAUSE.test(reply) || /[\x60]|^\s*>/m.test(reply)) return false;
  if (guidance?.startsWith(BATCH_NOTE) && !/\b(?:budget|credit|cost|spend|quota|cap|limit|enough|done|cancelled)\b|\$/i.test(reply)) {
    const progress = /\b(?:scanned|checked|processed|reviewed|completed)\s+(\d+)\s+(?:of|\/)\s+(\d+)\s+(?:phrases|keywords|batches|leads)\b/i.exec(reply);
    if (progress && Number(progress[1]) > 0 && Number(progress[1]) < Number(progress[2])) return true;
  }
  if (/\b(?:if|after|before|once|when|unless|until|tomorrow|later|scheduled|next time)\b/i.test(reply)) return false;
  const last = reply.split(/(?<=[.!])\s+|\n+/).at(-1)!.trim().replace(/^\*\*/, "");
  return /^(?:(?:next|now|then|continuing)[,:]?\s+)?(?:i'll|i will|let me|i'm going to)\s+(?:now\s+)?(?:run|look up|check|inspect|read|verify|fetch|search|scan|process|log|save|open|review|pull|write|retry|start|continue)\b/i.test(last) ||
    /^(?:i'm |i am )?(?:checking|scanning|searching|fetching|reading|running|logging|processing) .{1,250}\bnow[.!]*$/i.test(last);
}
