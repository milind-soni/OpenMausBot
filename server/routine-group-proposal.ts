import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RoutineRequestCardData } from "../shared/routine-request.ts";
import type { RoutineRequestStore } from "./routine-requests.ts";
import { writeFileAtomic } from "./atomic.ts";
import { routineRequestFingerprint } from "./routine-request-fingerprint.ts";
import { routineRequestCardDataSchema } from "./routine-request-schemas.ts";

export const proposalDirectory = (file: string, threadId: string) =>
  join(file + ".group-proposals", createHash("sha256").update(threadId).digest("hex"));

export function forgetGroupProposals(file: string, threadId: string) {
  try {
    rmSync(proposalDirectory(file, threadId), { recursive: true, force: true });
  } catch {
    console.error("Could not remove private automation proposals for a deleted conversation.");
  }
}

function saveGroupProposal(file: string, payload: RoutineRequestCardData): RoutineRequestCardData {
  const operation = payload.operation;
  if (!("botIds" in operation) || !operation.botIds) return payload;
  const { botIds, ...publicOperation } = operation;
  mkdirSync(proposalDirectory(file, payload.threadId), { recursive: true, mode: 0o700 });
  const fingerprint = routineRequestFingerprint(payload, payload.requestId);
  writeFileAtomic(join(proposalDirectory(file, payload.threadId), payload.requestId), JSON.stringify({ botIds, fingerprint }), { mode: 0o600 });
  // Older strict readers must reject this card instead of applying it to the owner alone.
  const stored = { ...payload, privateMembers: true, operation: publicOperation };
  return stored;
}

export function parseGroupProposal(file: string, card?: RoutineRequestCardData) {
  if (!card || typeof card !== "object" || !("privateMembers" in card)) return routineRequestCardDataSchema.safeParse(card);
  const { privateMembers, ...payload } = card;
  const { operation, requestId } = payload;
  const invalid = () => routineRequestCardDataSchema.safeParse(undefined);
  if (privateMembers !== true || typeof payload.threadId !== "string" || typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId) ||
      !operation || typeof operation !== "object" || "botIds" in operation) return invalid();
  try {
    const { botIds, fingerprint } = JSON.parse(readFileSync(join(proposalDirectory(file, payload.threadId), requestId), "utf8"));
    if (!Array.isArray(botIds)) return invalid();
    const parsed = routineRequestCardDataSchema.safeParse({ ...payload, operation: { ...operation, botIds } });
    return parsed.success && routineRequestFingerprint(parsed.data, requestId) === fingerprint ? parsed : invalid();
  } catch {
    return invalid();
  }
}

export function appendProposal(store: RoutineRequestStore, file: string, payload: RoutineRequestCardData,
  message: Parameters<RoutineRequestStore["appendMessage"]>[1]) {
  const { threadId, requestId } = payload;
  const stored = saveGroupProposal(file, payload);
  message.card.routineRequest = stored;
  try {
    return store.appendMessage(threadId, message);
  } catch (error) {
    try {
      if ("privateMembers" in stored && !store.messagesFor(threadId).some(line => line.card?.requestId === requestId)) {
        rmSync(join(proposalDirectory(file, threadId), requestId), { force: true });
      }
    } catch {
      console.error("Could not check or remove an unwritten automation proposal.");
    }
    throw error;
  }
}
