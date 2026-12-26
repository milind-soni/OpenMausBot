import type { MeetingBlockerAction } from "../shared/wire.ts";
import { meetingChoices } from "../shared/meeting-choice.ts";

const fold = (text: string) => text.toLocaleLowerCase().replace(/['’]/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function unclearDecision(text: string): boolean {
  const words = fold(text);
  return !words || /[?？؟]/u.test(text)
    || /^(?:what|how|why|which|who|when|(?:could|would|can) (?:you|we|i)|should (?:i|we)|do you|did i|does (?:that|this|it))\b/.test(words)
    || /\b(?:or|maybe|not|never|dont|neither|either|both|havent|unsure|let me (?:think|(?:double )?check)|need to check|still thinking|decide later|hold on|wait)\b/.test(words)
    || /\b(?:[a-l]|\d{1,2}) (?:and |plus )(?:option )?(?:[a-l]|\d{1,2})\b/.test(words) || /^[a-l] [a-l]$/.test(words)
    || /^(?:ok|okay|sure|all right|alright|sounds good|yeah|yep|yes|no|nope|either|both|i agree(?: with .+)?)$/.test(words);
}

export function wantsTime(text: string): boolean {
  const words = fold(text).replace(/^(?:ok |okay |please )+| please$/g, "");
  return /^(?:h+m+|um+|uh+|wait|hold (?:on|up)|hang on|pause|let me (?:think(?: about (?:it|that))?|finish|check)|im (?:still thinking|not ready yet))$/.test(words)
    || /^(?:(?:can|could) you )?(?:(?:wait|hold on|hang on|give me)(?: for)? )?(?:just )?(?:one|a|two|five|ten|a few|\d+) (?:moments?|secs?|seconds?|minutes?)$/.test(words);
}

export function askedForBlockers(text: string, names: readonly string[], prepared: boolean): boolean {
  let words = fold(text).replace(/^(?:(?:hi|hello|hey|so|ok|okay|guys|team|everyone|now|please|and|well) )+/, "");
  for (const name of names.map(fold)) {
    if (words.startsWith(name + " ")) words = words.slice(name.length + 1);
    if (words.endsWith(" " + name)) words = words.slice(0, -name.length - 1);
  }
  words = words.replace(/\byou (?:guys|all)\b/g, "you")
    .replace(/(?: (?:one by one|one at a time|right now|please|guys|today|team|everyone|in this room|here|that i can help with))+$/, "");
  if (prepared && /^(?:(?:are there|do (?:we|you) have) )?any brokers?$/.test(words)) return true;
  if (/^(?:(?:are there|is there|do (?:you|we|any of you) have|does (?:anyone|anybody) have|have we got) )?(?:any |any other |any more |a |open )?(?:blockers?|pending decisions?|questions? for me)(?: (?:for me|from me|on your end|on me))?$/.test(words)) return true;
  if (/^(?:whats|what is|is anything) (?:blocking|holding up) (?:you|us|anyone|the team)$/.test(words)) return true;
  if (/^(?:are (?:you|any of you)|is anyone|whos|who is) (?:stuck|blocked|waiting)(?: on me)?$/.test(words)) return true;
  if (/^(?:(?:do (?:you|any of you)|does anyone) need (?:anything|a decision)|what(?: decisions?)? do you need|what are you waiting for) from me$/.test(words)) return true;
  return /^(?:(?:can we|lets|can you|please) )?(?:go through|review|discuss|tell me|what are|list) (?:the |your |our |any )?blockers$/.test(words);
}

const ordinals = [
  ["a", "one", "first", "1st"], ["b", "two", "second", "2nd"], ["c", "three", "third", "3rd"],
  ["d", "four", "fourth", "4th"], ["e", "five", "fifth", "5th"], ["f", "six", "sixth", "6th"],
  ["g", "seven", "seventh", "7th"], ["h", "eight", "eighth", "8th"], ["i", "nine", "ninth", "9th"],
  ["j", "ten", "tenth", "10th"], ["k", "eleven", "eleventh", "11th"], ["l", "twelve", "twelfth", "12th"],
];

export function spokenBlockerAction(text: string, choices: readonly string[]): MeetingBlockerAction | { repeat: true } | null {
  const words = fold(text).replace(/^(?:(?:okay|ok|yeah|please|actually|lets) )+/, "").replace(/ (?:please|thanks)$/, "");
  if (/^(?:(?:can|could|would) you )?(?:repeat|say|read|tell me|go over|what (?:are|were))(?: (?:it|that|those|(?:the|these|those|my) (?:question|choices|options)))?(?: again)?$/.test(words)) return { repeat: true };
  if (/[?？؟]/u.test(text)) return null;
  if (/^(?:skip the (?:rest|remaining (?:questions|blockers))|stop (?:the )?(?:questions|blockers)|leave (?:them )?all open|thats all|end (?:the )?review)$/.test(words)) return { stop: true };
  if (/^(?:skip|pass|next|later|move on|come back(?: to (?:it|this|that)(?: one)?)? later|ask me later|leave (?:it |this |that |this one |that one )?open|(?:skip|park|defer) (?:it|this|this one|that|that one)(?: for now)?|next (?:one|question|blocker))$/.test(words)) return { later: true };
  if (/^(?:ill decide later|come back to (?:this|it|that)|move on to the next (?:one|question|blocker))$/.test(words)) return { later: true };
  if (!choices.length) return null;
  const correction = words.split(/ (?:sorry|actually|no|i mean|i meant) (?:make that )?/);
  if (correction.length === 2 && pick(correction[0]!, choices)) return pick(correction[1]!, choices);
  return pick(words, choices);
}

const REVERSES = new RegExp("(?:^| )(?:" + [
  "not|no|none|never|neither|nor|without|except|avoid|against|cannot|(?:do|does|did|is|are|was|were|have|has|wo|would|ca|could|should)nt",
  "stop|cancel|halt|reject|delay|postpone",
  "nicht|nichts|kein\\w*|nie|niemals|ohne|gegen|außer|stopp\\w*|abbrechen|ablehnen|verschieben",
].join("|") + ") ", "u");
/** Some of a label's words stand for it only if the rest cannot turn its meaning around: "deploy" is not "Do not
 * deploy". Those words are known in English and German, so a label in another script counts only when said whole. */
function standsFor(words: string, label: string): boolean {
  if (label === words) return true;
  const at = (" " + label + " ").indexOf(" " + words + " ");
  if (words.length < 4 || at < 0 || !/^[\p{Script=Latin}\p{N} ]+$/u.test(label)) return false;
  return !REVERSES.test(label.slice(0, at) + " " + label.slice(at + words.length) + " ");
}

function pick(words: string, choices: readonly string[]): { pick: number } | null {
  const selection = words.replace(/^(?:(?:lets |ill |i |we can )?(?:go with|take|choose|pick|select|prefer|want|do|use)|id like|my answer is) /, "").replace(/^the /, "");
  let position = selection.replace(/^(?:option|choice|number|letter) /, "").replace(/ (?:one|option|choice)$/, "");
  if (position !== selection) position = ({ bee: "b", be: "b", see: "c", sea: "c", dee: "d", won: "one", too: "two", to: "two", for: "four" } as Record<string, string>)[position] ?? position;
  const options = meetingChoices(choices);
  if (position === "i" && position === selection) return null;
  // "Two" can be a displayed key. "The second one" always refers to the order we read them in.
  const cardinal = ordinals.findIndex(keys => keys[1] === position);
  const key = cardinal < 0 ? position : String(cardinal + 1);
  if (/^[a-l]$/.test(key) || (/^\d{1,2}$/.test(key) && options.some(option => /^\d+$/.test(option.key)))) {
    const matches = options.flatMap((option, i) => option.key.toLowerCase() === key ? [i] : []);
    return matches.length === 1 ? { pick: matches[0]! + 1 } : null;
  }
  const at = ordinals.findIndex((keys, i) => position === String(i + 1) || keys.includes(position));
  if (at >= 0 && at < choices.length) return { pick: at + 1 };
  if (selection === "last one" || selection === "last option") return { pick: choices.length };
  const labels = options.map(option => fold(option.text).replace(/^the /, ""));
  if ((selection === "yes" || selection === "no") && labels.filter(label => label === selection).length === 1) return { pick: labels.indexOf(selection) + 1 };
  if (!selection || /^(?:yes|no|maybe|okay|not|either|both|first|second|third|the|one|that|this|i|what|why|which|can|how|or|and)\b/.test(selection)) return null;
  const matches = labels.flatMap((label, i) => standsFor(selection, label) ? [i] : []);
  return matches.length === 1 ? { pick: matches[0]! + 1 } : null;
}

export function addressedChoice(text: string, seats: readonly { id: string; name: string }[]) {
  const line = fold(text).replace(/^(?:actually |please |okay |sorry )+/, "").replace(/ (?:instead|please|thanks)$/, "");
  const names = seats.map(s => ({ id: s.id, name: fold(s.name) })).filter(s => s.name);
  const mentioned = names.filter(s => (" " + line + " ").includes(" " + s.name + " "));
  const directed = mentioned.filter(s => line.startsWith(s.name + " ") || line.startsWith("for " + s.name + " ") || line.endsWith(" for " + s.name));
  if (!directed.length) return null;
  if (mentioned.length !== 1) {
    const separated = mentioned.toSorted((a, b) => b.name.length - a.name.length)
      .reduce((words, seat) => words.replaceAll(" " + seat.name + " ", " | "), " " + line + " ");
    const parts = separated.split("|").map(part => part.trim().replace(/^and | (?:and|for)$/g, "").trim()).filter(Boolean);
    return { ambiguous: true, parts } as const;
  }
  const { name, id } = directed[0]!;
  const value = (line.endsWith(" for " + name) ? line.slice(0, -name.length - 5) : line.replace(/^for /, "").slice(name.length + 1))
    .replace(/^(?:make that|i meant|i mean|actually) /, "");
  return { id, value: /[?？؟]/u.test(text) ? value + "?" : value } as const;
}
