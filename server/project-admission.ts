import { isDeepStrictEqual } from "node:util";
import { PROJECT_COMPUTER_LABEL, projectComputerProblem, type ProjectComputer } from "./project-workspaces.ts";

interface AdmissionRequest {
  uid?: string;
  operation?: string;
  userInfo?: { username?: string };
  object?: ProjectComputer;
  oldObject?: ProjectComputer;
  resource?: { group?: string; version?: string; resource?: string };
}

export interface ComputerAdmissionReview {
  apiVersion?: string;
  kind?: string;
  request?: AdmissionRequest;
}

export interface ComputerAdmissionOptions {
  classRef: string;
  apiServiceAccount: string;
  controllerServiceAccount: string;
  legacyControllerServiceAccount: string;
}

function same(value: unknown, other: unknown): boolean {
  return isDeepStrictEqual(value, other);
}

function denial(uid: string, message: string) {
  return { uid, allowed: false, status: { code: 403, reason: "Forbidden", message } };
}

const LEGACY_FIELDS = new Set(["classRef", "owner", "desiredState", "persistence", "gatewayTokenHash"]);
const PROJECT_FIELDS = ["projectRef", "user", "task", "worktree", "subPath", "commonGitSubPath", "idleTimeoutMinutes"] as const;
const DNS_NAME = /^[a-z0-9](?:[-a-z0-9]{0,251}[a-z0-9])?$/;
const TOKEN_HASH = /^[0-9a-f]{64}$/;

function legacyComputerProblem(computer: ProjectComputer): string | null {
  if (computer.apiVersion !== "mausbot.io/v1alpha1" || computer.kind !== "Computer") return "object must be mausbot.io/v1alpha1 Computer";
  const spec = computer.spec;
  if (!computer.metadata?.name || !DNS_NAME.test(computer.metadata.name) || !spec) return "metadata.name and spec are required";
  const unknown = Object.keys(spec).find(key => !LEGACY_FIELDS.has(key));
  if (unknown) return `spec.${unknown} requires the Project Computer label and API shape`;
  const owner = spec.owner as unknown as { kind?: unknown; id?: unknown } | undefined;
  if (owner?.kind !== "bot" || typeof owner.id !== "string" || !owner.id) return "legacy Computer owner must be a bot";
  if (typeof spec.classRef !== "string" || !spec.classRef) return "legacy Computer classRef is required";
  if (spec.desiredState !== "Running" && spec.desiredState !== "Stopped" && spec.desiredState !== "Deleted") return "invalid legacy Computer desiredState";
  if (typeof spec.persistence?.claimName !== "string" || !DNS_NAME.test(spec.persistence.claimName)) return "invalid legacy Computer claimName";
  if (!TOKEN_HASH.test(spec.gatewayTokenHash ?? "")) return "spec.gatewayTokenHash must be a SHA-256 digest";
  return null;
}

function isProjectComputer(computer: ProjectComputer | undefined): boolean {
  return computer?.metadata?.labels?.[PROJECT_COMPUTER_LABEL] === "true" || PROJECT_FIELDS.some(field => computer?.spec?.[field] !== undefined);
}

function reviewProject(request: AdmissionRequest, options: ComputerAdmissionOptions, isApi: boolean, isController: boolean) {
  const uid = request.uid!;
  if (!isApi && !isController) return denial(uid, "Project Computers may be written only through the MausBot API");
  const problem = projectComputerProblem(request.object ?? {}, options.classRef);
  if (problem) return denial(uid, problem);
  if (request.operation === "CREATE") {
    if (!isApi) return denial(uid, "Only the MausBot API may create Project Computers");
    return { uid, allowed: true };
  }
  const old = request.oldObject;
  if (!old || projectComputerProblem(old, options.classRef) !== null) return denial(uid, "The existing Project Computer is invalid");
  const currentSpec = request.object!.spec!;
  const oldSpec = old.spec!;
  for (const field of ["classRef", "owner", "projectRef", "user", "task", "worktree", "subPath", "commonGitSubPath", "idleTimeoutMinutes", "gatewayTokenHash"] as const) {
    if (!same(currentSpec[field], oldSpec[field])) return denial(uid, `spec.${field} is immutable`);
  }
  if (request.object?.metadata?.name !== old.metadata?.name) return denial(uid, "metadata.name is immutable");
  if (isController && !same(currentSpec, oldSpec)) {
    const idleStop = oldSpec.desiredState === "Running" && currentSpec.desiredState === "Stopped" &&
      same({ ...currentSpec, desiredState: oldSpec.desiredState }, oldSpec);
    if (!idleStop) return denial(uid, "Project reconciliation may only stop an idle Running Computer");
  }
  return { uid, allowed: true };
}

function reviewLegacy(request: AdmissionRequest, isApi: boolean, isLegacyController: boolean) {
  const uid = request.uid!;
  if (!isApi && !isLegacyController) return denial(uid, "legacy Computers may be written only by the MausBot API or computer-controller");
  const problem = legacyComputerProblem(request.object ?? {});
  if (problem) return denial(uid, problem);
  if (request.operation === "CREATE") {
    if (!isApi) return denial(uid, "Only the MausBot API may create legacy Computers");
    return { uid, allowed: true };
  }
  const old = request.oldObject;
  if (!old || isProjectComputer(old) || legacyComputerProblem(old) !== null) return denial(uid, "The existing legacy Computer is invalid");
  if (request.object?.metadata?.name !== old.metadata?.name) return denial(uid, "metadata.name is immutable");
  if (isLegacyController && !same(request.object?.spec, old.spec)) return denial(uid, "computer-controller may change only legacy Computer metadata and status");
  if (!same(request.object?.spec?.owner, old.spec?.owner) || !same(request.object?.spec?.persistence, old.spec?.persistence)) {
    return denial(uid, "legacy Computer owner and persistence are immutable");
  }
  return { uid, allowed: true };
}

export function reviewComputerAdmission(review: ComputerAdmissionReview, options: ComputerAdmissionOptions) {
  const request = review.request;
  const uid = request?.uid ?? "";
  if (!request || !uid || request.resource?.group !== "mausbot.io" || request.resource.version !== "v1alpha1" || request.resource.resource !== "computers") {
    return denial(uid, "Malformed Computer AdmissionReview");
  }
  if (request.operation !== "CREATE" && request.operation !== "UPDATE") return denial(uid, "Unsupported Computer admission operation");
  const username = request.userInfo?.username;
  const isApi = username === options.apiServiceAccount;
  if (isProjectComputer(request.object) || isProjectComputer(request.oldObject)) {
    return reviewProject(request, options, isApi, username === options.controllerServiceAccount);
  }
  return reviewLegacy(request, isApi, username === options.legacyControllerServiceAccount);
}

export function projectAdmissionOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ComputerAdmissionOptions | null {
  const classRef = env.OMB_COMPUTER_CLASS;
  const apiServiceAccount = env.OMB_PROJECT_API_SERVICE_ACCOUNT;
  const controllerServiceAccount = env.OMB_PROJECT_CONTROLLER_SERVICE_ACCOUNT;
  const legacyControllerServiceAccount = env.OMB_LEGACY_CONTROLLER_SERVICE_ACCOUNT;
  if (!classRef || !apiServiceAccount || !controllerServiceAccount || !legacyControllerServiceAccount) return null;
  return { classRef, apiServiceAccount, controllerServiceAccount, legacyControllerServiceAccount };
}

export function admissionResponse(review: ComputerAdmissionReview, options: ComputerAdmissionOptions) {
  return {
    apiVersion: "admission.k8s.io/v1",
    kind: "AdmissionReview",
    response: reviewComputerAdmission(review, options),
  };
}
