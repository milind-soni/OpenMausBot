import { isDeepStrictEqual } from "node:util";
import { projectComputerProblem, type ProjectComputer } from "./project-workspaces.ts";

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
}

function same(value: unknown, other: unknown): boolean {
  return isDeepStrictEqual(value, other);
}

function denial(uid: string, message: string) {
  return { uid, allowed: false, status: { code: 403, reason: "Forbidden", message } };
}

export function reviewComputerAdmission(review: ComputerAdmissionReview, options: ComputerAdmissionOptions) {
  const request = review.request;
  const uid = request?.uid ?? "";
  if (!request || !uid || request.resource?.group !== "mausbot.io" || request.resource.version !== "v1alpha1" || request.resource.resource !== "computers") {
    return denial(uid, "Malformed Computer AdmissionReview");
  }
  const username = request.userInfo?.username;
  const isApi = username === options.apiServiceAccount;
  const isController = username === options.controllerServiceAccount;
  if (!isApi && !isController) return denial(uid, "Project Computers may be written only through the MausBot API");
  if (request.operation !== "CREATE" && request.operation !== "UPDATE") return denial(uid, "Unsupported Computer admission operation");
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
  for (const field of ["classRef", "owner", "projectRef", "user", "task", "worktree", "subPath", "idleTimeoutMinutes", "persistence", "gatewayTokenHash"] as const) {
    if (!same(currentSpec[field], oldSpec[field])) return denial(uid, `spec.${field} is immutable`);
  }
  if (request.object?.metadata?.name !== old.metadata?.name) return denial(uid, "metadata.name is immutable");
  if (isController && !same(currentSpec, oldSpec)) return denial(uid, "Project reconciliation may not change Computer spec");
  return { uid, allowed: true };
}

export function projectAdmissionOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ComputerAdmissionOptions | null {
  const classRef = env.OMB_COMPUTER_CLASS;
  const apiServiceAccount = env.OMB_PROJECT_API_SERVICE_ACCOUNT;
  const controllerServiceAccount = env.OMB_PROJECT_CONTROLLER_SERVICE_ACCOUNT;
  if (!classRef || !apiServiceAccount || !controllerServiceAccount) return null;
  return { classRef, apiServiceAccount, controllerServiceAccount };
}

export function admissionResponse(review: ComputerAdmissionReview, options: ComputerAdmissionOptions) {
  return {
    apiVersion: "admission.k8s.io/v1",
    kind: "AdmissionReview",
    response: reviewComputerAdmission(review, options),
  };
}
