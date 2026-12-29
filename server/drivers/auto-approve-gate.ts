// When may the harness answer a permission request with nobody watching?
//
// Full access is a standing decision to approve a provider's permission requests, so a driver may answer them itself.
// It is the only level that says so, and a level that is not set is not Full access. A question is a person being
// asked, not a permission, so it always reaches them. And the safety floor holds back a command on its never-list, so
// an automatic allow becomes no answer at all and a person decides.
//
// Every driver that answers its own permission requests goes through this, so the rule is written once.
import { acpAnswersAlone, answersAlone } from "./permission-command.ts";

export interface AloneDecision {
  /** The level the turn runs at. Only Full access answers with nobody watching. */
  approvalMode?: string;
  /** The request is a question for the person, not a permission the engine asked for. */
  isQuestion?: boolean;
  /** The command the request names, read as the safety floor reads it. */
  command?: unknown;
}

/**
 * Whether the harness may answer this permission request itself. `command` is the command line the floor reads: an
 * argv is read as the shell would see it, and a command the floor cannot read is not answered either, because the
 * floor cannot tell what would run.
 */
export function mayAnswerAlone(input: AloneDecision): boolean {
  if (input.isQuestion) return false;
  if (input.approvalMode !== "full") return false;
  return answersAlone(input.command);
}

/**
 * Whether an ACP agent may answer a permission request with nobody watching. The agent's own hook decides for that
 * agent: it already says which of its requests it may answer alone at its own levels (a file edit inside the turn's
 * folder at Auto-accept edits, for one). A turn that runs at Full access with no explicit level answers alone too.
 */
export function acpMayAnswerAlone(input: {
  agentSaysAlone: boolean;
  fullAuto: boolean;
  approvalMode?: string;
  isQuestion: boolean;
  rawInput: unknown;
}): boolean {
  if (input.isQuestion) return false;
  if (!input.agentSaysAlone && !(input.fullAuto && input.approvalMode === undefined)) return false;
  return acpAnswersAlone(input.rawInput);
}
