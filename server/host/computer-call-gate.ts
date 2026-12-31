import { lazyClaimFailedText, lazyClaimRetryText, settledWithin, startAutoVmClaim, startupOverlap, type AutoVmClaimSlot, type AutoVmClaimTable } from "../auto-vm-claims.ts";
import { CONTROL_HANDED_BACK, CONTROL_NOT_READY, TURN_ENDED, type ControlState } from "../control-client.ts";
import { computerPersonAwayText } from "../computer-wait.ts";
import { RUNNING_CALL_PARAM, type CallStanding } from "../mcp-call-watch.ts";
import { yourComputerCallWaits, yourComputerWaiting, yourComputerCallFrom } from "../your-computer-consent.ts";
import type { TurnOwner } from "../turn-resources.ts";
import type { createSharedVmControl } from "./shared-vm-control.ts";
import type { createComputerGateAnswers } from "./computer-gate-answers.ts";

/** What a check asks about people taking the computer, as the gate's last two arguments: `takes` asks for the count so far,
 * `takes=<count>` whether a person took this computer after that count. */
export function takesAsked(query: URLSearchParams): [since: number | undefined, countTakes: boolean] {
  const count = query.get("takes");
  const since = count !== null && /^\d+$/.test(count) ? Number(count) : undefined;
  return [Number.isSafeInteger(since) ? since : undefined, count !== null];
}

/** Whether a call sent at `arrived`, by this machine's clock, was sent before the turn began: the bridge and its bearer outlast a
 * turn, so a call that waited in the bridge must not act on the next turn's leave, nor be journalled as the next turn's. */
export function fromEarlierTurn(arrived: string | null, turn: { turnStartedAt?: number }): boolean {
  return arrived !== null && turn.turnStartedAt !== undefined && Number(arrived) <= turn.turnStartedAt;
}

/** What the once-a-second question about a call under way carries, or null when a check asks something else. */
export function runningCallAsked(query: URLSearchParams): { arrived: string; since: number | undefined } | null {
  const arrived = query.get(RUNNING_CALL_PARAM);
  return arrived === null ? null : { arrived, since: takesAsked(query)[0] };
}

/** How a call under way stands. It only looks: it waits for nothing, claims nothing and counts nowhere as a call. */
export function createCallStanding<T extends { threadId: string; generation: string; botId: string; turnStartedAt?: number }>(deps: {
  sharedVm: Pick<ReturnType<typeof createSharedVmControl>, "snapshot" | "lastTake">;
  computerGateAnswers: Pick<ReturnType<typeof createComputerGateAnswers>, "personCame">;
  internalCapabilityIsActive: (capability: T) => boolean;
}) {
  return (turn: T, call: { arrived: string | null; since: number | undefined }): CallStanding => {
    if (fromEarlierTurn(call.arrived, turn) || !deps.internalCapabilityIsActive(turn)) return "ended";
    const { botId, threadId, generation } = turn;
    const person = { held: () => deps.sharedVm.snapshot(botId, threadId).held, lastTake: () => deps.sharedVm.lastTake(botId, threadId) };
    return deps.computerGateAnswers.personCame({ threadId, generation }, person, call.since ?? Infinity) ? "person" : "on";
  };
}

/** What a bridge's request to the control address gets: how a call under way stands, or a check of a call that wants to act,
 * which is counted once however often it is asked `again`. */
export function createControlAnswer<T extends { turnStartedAt?: number }>(deps: {
  gate: (turn: T, signal: AbortSignal | undefined, call: ReturnType<typeof yourComputerCallFrom>, since: number | undefined, countTakes: boolean) => Promise<ControlState>;
  standing: (turn: T, call: { arrived: string | null; since: number | undefined }) => CallStanding;
  counted: (turn: T, again: boolean) => void;
}) {
  return async (turn: T, query: URLSearchParams, signal?: AbortSignal): Promise<ControlState | { standing: CallStanding }> => {
    const running = runningCallAsked(query);
    if (running) return { standing: deps.standing(turn, running) };
    if (fromEarlierTurn(query.get("arrived"), turn)) return TURN_ENDED;
    const [since, countTakes] = takesAsked(query);
    deps.counted(turn, since !== undefined);
    return deps.gate(turn, signal, yourComputerCallFrom(query), since, countTakes);
  };
}

export function createComputerCallGate<T extends { threadId: string; generation: string; botId: string; turnStartedAt?: number }>(deps: {
  autoVmClaims: AutoVmClaimTable;
  sharedVm: ReturnType<typeof createSharedVmControl>;
  computerGateAnswers: ReturnType<typeof createComputerGateAnswers>;
  turnComputerResources: ReadonlyMap<string, { owner: TurnOwner; resource: string }>;
  claimTurnResource: (owner: TurnOwner, resource: string) => boolean;
  internalCapabilityIsActive: (capability: T) => boolean;
  COMPUTER_CALL_WAIT_MS: number;
  COMPUTER_CALL_ACT_WITHIN_MS: number;
  COMPUTER_CALL_POLL_MS: number;
  COMPUTER_WAIT_MAX_MS: number;
}) {
  const { autoVmClaims, sharedVm, computerGateAnswers, turnComputerResources, claimTurnResource, internalCapabilityIsActive, COMPUTER_CALL_WAIT_MS, COMPUTER_CALL_ACT_WITHIN_MS, COMPUTER_CALL_POLL_MS, COMPUTER_WAIT_MAX_MS } = deps;
  return computerCallGate;

  /** Waits here up to COMPUTER_CALL_WAIT_MS; a call that waited through a person's hold, or whose turn ended, is never performed. `since`, a `takeSequence`, is where a call that waited its turn counts takes from. */
  async function computerCallGate(internalCapability: T, signal?: AbortSignal, call?: ReturnType<typeof yourComputerCallFrom>, since?: number, countTakes = false): Promise<ControlState> {
    const returned = yourComputerCallWaits(internalCapability);
    try { return await waitAtGate(internalCapability, signal, call, since, countTakes); } finally { returned(); }
  }

  async function waitAtGate(internalCapability: T, signal?: AbortSignal, call?: ReturnType<typeof yourComputerCallFrom>, since?: number, countTakes = false): Promise<ControlState> {
    const { botId, threadId, generation } = internalCapability;
    const askedAt = Date.now();
    const deadline = askedAt + COMPUTER_CALL_WAIT_MS;
    let initiator: AutoVmClaimSlot | undefined;
    let personHeld = false; const owner = { threadId, generation }, person = { held: () => sharedVm.snapshot(botId, threadId).held, lastTake: () => sharedVm.lastTake(botId, threadId) }, tookFrom = Math.min(since ?? Infinity, sharedVm.takeSequence());
    for (;;) {
      const snapshot = sharedVm.snapshot(botId, threadId);
      const helpOpen = snapshot.helpReason !== null;
      const slot = autoVmClaims.get(threadId);
      const lazyClaim = slot && slot.owner.generation === generation ? slot : undefined;
      let held: ControlState;
      if (snapshot.held && snapshot.heldSinceMs !== null && Date.now() - snapshot.heldSinceMs >= COMPUTER_WAIT_MAX_MS) {
        return { held: true, helpOpen, blockedReason: computerPersonAwayText(COMPUTER_WAIT_MAX_MS) };
      } else if (snapshot.held) {
        personHeld = true;
        held = { held: true, helpOpen, reason: "person" };
      } else if (lazyClaim?.failed) {
        // A rejected lazy claim refuses every screen call for the rest of the generation: never forward onto a desktop this turn never claimed.
        return { held: true, helpOpen: false, blockedReason: lazyClaimFailedText(lazyClaim) };
      } else if (lazyClaim?.lazy && !lazyClaim.claimed) {
        if (!lazyClaim.begin) initiator = lazyClaim;
        startAutoVmClaim(autoVmClaims, threadId, generation, call);
        if (lazyClaim.begin && Date.now() < deadline && !signal?.aborted) {
          if (await computerGateAnswers.waitForClaim(lazyClaim.begin, deadline, owner, person, tookFrom, signal)) personHeld = true;
          if (lazyClaim.claimed || lazyClaim.failed || sharedVm.snapshot(botId, threadId).held) continue;
          if (lazyClaim.retryReason) return { held: true, helpOpen: false, blockedReason: computerGateAnswers.retry(owner, personHeld, lazyClaimRetryText(lazyClaim)) };
        }
        held = computerGateAnswers.held(yourComputerWaiting(threadId, generation) ?? computerGateAnswers.contention(owner) ?? lazyClaim.pendingReason ?? CONTROL_NOT_READY, helpOpen); personHeld ||= held.reason === "person";
      } else {
        const computer = turnComputerResources.get(threadId);
        if (computer && computer.owner.generation === generation && !claimTurnResource(computer.owner, computer.resource)) {
          held = computerGateAnswers.held(computerGateAnswers.contention(computer.owner) ?? CONTROL_NOT_READY, helpOpen); personHeld ||= held.reason === "person";
        } else if (!internalCapabilityIsActive(internalCapability)) {
          // A call from a turn that is over never reaches the screen.
          return { held: true, helpOpen, blockedReason: "This turn no longer has this computer, so this call was not performed." };
        } else if (personHeld || computerGateAnswers.personCame(owner, person, tookFrom)) {
          return { held: true, helpOpen, blockedReason: CONTROL_HANDED_BACK };
        } else {
          const now = Date.now();
          const startupMs = startupOverlap(askedAt, now, initiator === lazyClaim ? initiator : undefined);
          if (signal?.aborted || now > deadline || now - askedAt - startupMs > COMPUTER_CALL_ACT_WITHIN_MS) {
            return { held: true, helpOpen, blockedReason: computerGateAnswers.waited(owner) };
          }
          return { held: false, helpOpen, ...(countTakes || lazyClaim?.localVmStartup ? { takeSequence: tookFrom } : {}), ...(countTakes ? { turn: internalCapability.turnStartedAt } : {}), ...(startupMs ? { startupMs } : {}) };
        }
      }
      if (Date.now() >= deadline || signal?.aborted || !internalCapabilityIsActive(internalCapability)) return held;
      await settledWithin(null, Math.min(COMPUTER_CALL_POLL_MS, deadline - Date.now()), signal);
    }
  }
}
