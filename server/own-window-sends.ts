// The lines the desktop app's own window sent, noted at the one route that can tell. In the desktop app a change reaches
// the server only with the window's private capability (request-auth.ts DESKTOP_OWNER_HEADER), so a bot's shell on this
// machine can never send such a line. Bound to the thread and the words, like typed-sends.ts, so a bot that reads a
// sendId in a transcript cannot lend it to words of its own. In memory on purpose: after a restart a line is nobody's
// again, which only takes the owner's lent computers away. A phone paired with the desktop's companion (request-auth.ts
// companionDevice) is noted apart: its lines count as the owner's for lent computers only (ownersLine), never for the
// window's other powers such as a linked Chrome or standing approvals (ownWindowLine).
import { createHash } from "node:crypto";

import { createPhoneSends, type PhoneSends } from "./phones/sends.ts";

/** Where a noted send came from: the desktop app's own window, or the phone paired with its companion. */
export type OwnSendFrom = "window" | "companion";
// Kept apart, so a paired phone's many sends never push out the proof of a send from the window.
const sends: Record<OwnSendFrom, PhoneSends> = { window: createPhoneSends(), companion: createPhoneSends() };

const proof = (from: OwnSendFrom, threadId: string, sendId: string, text: string): string =>
  createHash("sha256").update(JSON.stringify([from === "window" ? "own-window" : "companion", threadId, sendId, text])).digest("base64");
const settingsSends = createPhoneSends();

const inFlight = new Map<string, number>();

/**
 * A send from the window, known from before it is accepted: the turn it starts may set up (and read its line) before
 * the send answers. The answer settles it: kept for a send that was accepted, gone for one that was refused.
 */
function starting(sends: ReturnType<typeof createPhoneSends>, key: string): (accepted: boolean) => void {
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  let settled = false;
  return (accepted) => {
    if (settled) return;
    settled = true;
    const left = inFlight.get(key)! - 1;
    if (left) inFlight.set(key, left);
    else inFlight.delete(key);
    if (accepted) sends.note(key);
  };
}

export function ownWindowSendStarting(threadId: string, sendId: string, text: string, from: OwnSendFrom = "window") {
  return starting(sends[from], proof(from, threadId, sendId, text));
}

const settingsProof = (threadId: string, sendId: string, text: string, person: string) =>
  "settings:" + proof("window", threadId, sendId, JSON.stringify([person, text]));

export function settingsSendStarting(threadId: string, sendId: string, text: string, person: string) {
  return starting(settingsSends, settingsProof(threadId, sendId, text, person));
}

export function settingsSessionLine(threadId: string, sendId: string, text: string, person: string): boolean {
  const key = settingsProof(threadId, sendId, text, person);
  return settingsSends.has(key) || inFlight.has(key);
}

type Line = { role?: string; text?: string; sendId?: string; sender?: unknown; peerAsk?: unknown; relayed?: boolean; via?: string; aside?: unknown; fromApp?: unknown };

function noted(from: OwnSendFrom, threadId: string, line: Line | undefined): boolean {
  if (!line || line.role !== "user" || line.sender || line.peerAsk || line.relayed || line.via !== undefined || line.aside || line.fromApp) return false;
  if (line.sendId === undefined || line.text === undefined) return false;
  const key = proof(from, threadId, line.sendId, line.text);
  return sends[from].has(key) || inFlight.has(key);
}

/** A person's line the desktop app's own window sent: no signed-in sender, relay, app or bot wrote it. */
export function ownWindowLine(threadId: string, line: Line | undefined): boolean {
  return noted("window", threadId, line);
}

/** For lent computers only: a line the window sent, or one the phone paired with the desktop's companion sent. */
export function ownersLine(threadId: string, line: Line | undefined): boolean {
  return noted("window", threadId, line) || noted("companion", threadId, line);
}
