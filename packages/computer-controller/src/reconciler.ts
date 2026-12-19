import { createHash } from 'node:crypto';
import {
  type Computer,
  type ComputerClass,
  type ComputerCondition,
  type ComputerIdentity,
  type ComputerStatus,
  type DesiredState,
  type Phase,
  type Project,
  API_VERSION,
  AUTHENTICATED_ACTIVITY_ANNOTATION,
  COMMON_GIT_MOUNT_PATH,
  COMPUTER_KIND,
  COMPUTER_UID_LABEL,
  FINALIZER,
  IDLE_TIMEOUT_MS,
  PART_OF_LABEL,
  PART_OF_VALUE,
  PROJECT_KIND,
  WORKTREE_MOUNT_PATH,
} from './types.js';
import { ownershipProblem, type ObservedOwnership, type OwnershipProblem } from './ownership.js';
import { projectPvcName, type ObservedProjectPvc } from './project-reconciler.js';
import { computerIdentity, sameIdentity, validateComputerSpec } from './validation.js';

export interface K8sClient {
  createActivityIdentity(spec: ActivityIdentitySpec): Promise<void>;
  createService(spec: ServiceSpec): Promise<void>;
  createPod(spec: PodSpec): Promise<void>;
  deletePod(name: string, namespace: string): Promise<void>;
  deleteService(name: string, namespace: string): Promise<void>;
  stopComputer(name: string, namespace: string): Promise<void>;
  patchComputerStatus(name: string, namespace: string, status: ComputerStatus): Promise<void>;
  addFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
  removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
}

export type Action =
  | { kind: 'create-activity-identity'; identity: ActivityIdentitySpec }
  | { kind: 'create-service'; service: ServiceSpec }
  | { kind: 'create-pod'; pod: PodSpec }
  | { kind: 'delete-pod' }
  | { kind: 'delete-service' }
  | { kind: 'stop-computer' }
  | { kind: 'patch-status'; status: ComputerStatus }
  | { kind: 'add-finalizer' }
  | { kind: 'remove-finalizer' };

export interface ActivityIdentitySpec {
  serviceAccountName: string;
  roleName: string;
  roleBindingName: string;
  computerName: string;
  namespace: string;
  ownerRef: OwnerRefSpec;
}

export interface ServiceSpec {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  selector: Record<string, string>;
  ownerRef: OwnerRefSpec;
}

export interface PodSpec {
  name: string;
  namespace: string;
  image: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  claimName: string;
  commonGitSubPath: string;
  worktreeSubPath: string;
  commonGitMountPath: typeof COMMON_GIT_MOUNT_PATH;
  worktreeMountPath: typeof WORKTREE_MOUNT_PATH;
  digest: string;
  labels: Record<string, string>;
  ownerRef: OwnerRefSpec;
  gatewayTokenHash: string;
  activityServiceAccountName: string;
}

export interface OwnerRefSpec {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller: boolean;
  blockOwnerDeletion: boolean;
}

export interface ObservedChildPod extends ObservedOwnership {
  exists: boolean;
  phase?: string;
  readyConditionStatus?: string;
  deletionTimestamp?: string;
  digest?: string;
}

export interface ObservedChildService extends ObservedOwnership {
  exists: boolean;
  selector?: Record<string, string>;
  port?: number;
}

export interface ObservedState {
  computer: Computer;
  computerClass: ComputerClass | null;
  project: Project | null;
  projectPvc: ObservedProjectPvc;
  activityIdentity?: { exists: boolean };
  peers: readonly Computer[];
  pod: ObservedChildPod;
  service: ObservedChildService;
  nowMs?: number;
}

export interface ReconcileResult {
  actions: Action[];
}

function condition(
  statusValue: 'True' | 'False' | 'Unknown',
  reason: string,
  message: string,
  observedGeneration?: number,
): ComputerCondition {
  return {
    type: 'Ready',
    status: statusValue === 'True' ? 'true' : statusValue === 'False' ? 'false' : 'Unknown',
    lastTransitionTime: new Date().toISOString(),
    reason,
    message,
    ...(observedGeneration !== undefined ? { observedGeneration } : {}),
  };
}

function authenticatedActivityAt(computer: Computer): string | undefined {
  const values = [
    computer.status?.lastActivityAt,
    (computer.metadata?.annotations as Record<string, string> | undefined)?.[AUTHENTICATED_ACTIVITY_ANNOTATION],
  ].filter((value): value is string => value !== undefined && Number.isFinite(Date.parse(value)));
  return values.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function status(
  computer: Computer,
  phase: Phase,
  reason: string,
  message: string,
  ready = false,
  podName?: string,
  endpoint?: string,
): ComputerStatus {
  const result: ComputerStatus = {
    phase,
    conditions: [condition(ready ? 'True' : 'False', reason, message, computer.metadata?.generation)],
    observedGeneration: computer.metadata?.generation,
    identity: computer.spec ? computerIdentity(computer.spec) : undefined,
    lastActivityAt: authenticatedActivityAt(computer),
  };
  if (podName !== undefined) result.podName = podName;
  if (endpoint !== undefined) result.endpoint = endpoint;
  return result;
}

function childName(uid: string): string {
  return `computer-${uid}`;
}

function endpoint(uid: string, namespace: string): string {
  return `http://${childName(uid)}.${namespace}.svc.cluster.local:8787`;
}

function commonLabels(uid: string): Record<string, string> {
  return {
    [PART_OF_LABEL]: PART_OF_VALUE,
    [COMPUTER_UID_LABEL]: uid,
  };
}

function activityIdentityName(uid: string): string {
  return `computer-activity-${uid}`;
}

function ownerRef(computer: Computer): OwnerRefSpec {
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_KIND,
    name: computer.metadata?.name ?? '',
    uid: computer.metadata?.uid ?? '',
    controller: true,
    blockOwnerDeletion: true,
  };
}

function hasFinalizer(computer: Computer): boolean {
  return (computer.metadata?.finalizers ?? []).includes(FINALIZER);
}

function writerKey(identity: ComputerIdentity): string {
  return JSON.stringify([identity.projectRef, identity.user, identity.task, identity.worktree, identity.subPath]);
}

function writerRank(computer: Computer): [number, string, string] {
  const createdValue = computer.metadata?.creationTimestamp;
  const created = createdValue ? new Date(createdValue).getTime() : Number.MAX_SAFE_INTEGER;
  return [created, computer.metadata?.name ?? '', computer.metadata?.uid ?? ''];
}

function isSecondWriter(state: ObservedState): boolean {
  const current = state.computer;
  if (!current.spec) return false;
  const key = writerKey(computerIdentity(current.spec));
  const writers = [current, ...state.peers.filter((peer) => {
    if (peer.metadata?.uid === current.metadata?.uid || !peer.spec) return false;
    return peer.spec.desiredState === 'Running' &&
      peer.metadata?.deletionTimestamp === undefined &&
      writerKey(computerIdentity(peer.spec)) === key;
  })];
  writers.sort((a, b) => {
    const ar = writerRank(a);
    const br = writerRank(b);
    return ar[0] - br[0] || ar[1].localeCompare(br[1]) || ar[2].localeCompare(br[2]);
  });
  return writers[0]?.metadata?.uid !== current.metadata?.uid;
}

function ownershipMessage(kind: string, name: string, problem: Exclude<OwnershipProblem, null>): string {
  return `${kind} ${name} is ${problem}; resource quarantined`;
}

function childProblem(state: ObservedState, uid: string): { kind: string; problem: Exclude<OwnershipProblem, null> } | null {
  if (state.pod.exists) {
    const problem = ownershipProblem(state.pod, uid, COMPUTER_KIND);
    if (problem) return { kind: 'Pod', problem };
  }
  if (state.service.exists) {
    const problem = ownershipProblem(state.service, uid, COMPUTER_KIND);
    if (problem) return { kind: 'Service', problem };
  }
  return null;
}

function desiredPodSpec(computer: Computer, computerClass: ComputerClass, project: Project): PodSpec {
  const spec = computer.spec!;
  const clsSpec = computerClass.spec!;
  const uid = computer.metadata?.uid ?? '';
  const base = {
    name: childName(uid),
    namespace: computer.metadata?.namespace ?? 'default',
    image: clsSpec.image,
    resources: clsSpec.resources,
    runtimeClassName: clsSpec.runtimeClassName,
    claimName: projectPvcName(project),
    commonGitSubPath: spec.commonGitSubPath!,
    worktreeSubPath: spec.subPath!,
    commonGitMountPath: COMMON_GIT_MOUNT_PATH,
    worktreeMountPath: WORKTREE_MOUNT_PATH,
    labels: commonLabels(uid),
    ownerRef: ownerRef(computer),
    gatewayTokenHash: spec.gatewayTokenHash,
    activityServiceAccountName: activityIdentityName(uid),
  } as const;
  const digestInput = {
    image: base.image,
    resources: base.resources,
    runtimeClassName: base.runtimeClassName,
    claimName: base.claimName,
    commonGitSubPath: base.commonGitSubPath,
    worktreeSubPath: base.worktreeSubPath,
    commonGitMountPath: base.commonGitMountPath,
    worktreeMountPath: base.worktreeMountPath,
    gatewayTokenHash: base.gatewayTokenHash,
    activityReporter: true,
    activityServiceAccountName: base.activityServiceAccountName,
  };
  return {
    ...base,
    digest: createHash('sha256').update(JSON.stringify(digestInput)).digest('hex'),
  };
}

function cleanupActions(state: ObservedState, includeService: boolean): Action[] {
  const actions: Action[] = [];
  if (state.pod.exists) actions.push({ kind: 'delete-pod' });
  if (includeService && state.service.exists) actions.push({ kind: 'delete-service' });
  return actions;
}

function conflictResult(
  state: ObservedState,
  phase: Phase,
  child: { kind: string; problem: Exclude<OwnershipProblem, null> },
  extraActions: Action[] = [],
): ReconcileResult {
  const name = childName(state.computer.metadata?.uid ?? '');
  const reason = child.problem === 'ambiguous' ? 'AmbiguousOwner' : 'OwnerConflict';
  return {
    actions: [
      ...extraActions,
      {
        kind: 'patch-status',
        status: status(state.computer, phase, reason, ownershipMessage(child.kind, name, child.problem)),
      },
    ],
  };
}

export function reconcile(state: ObservedState): ReconcileResult {
  const { computer, computerClass, project } = state;
  const spec = computer.spec;
  const uid = computer.metadata?.uid ?? '';
  const namespace = computer.metadata?.namespace ?? 'default';
  const deleted = computer.metadata?.deletionTimestamp !== undefined;
  const desiredState: DesiredState = deleted ? 'Deleted' : (spec?.desiredState ?? 'Running');
  const actions: Action[] = [];

  if (deleted && !hasFinalizer(computer)) return { actions };

  if (deleted) {
    const problem = childProblem(state, uid);
    if (problem) return conflictResult(state, 'Terminating', problem);
    const blocking = state.pod.exists || state.service.exists;
    actions.push(...cleanupActions(state, true));
    if (blocking) {
      actions.push({
        kind: 'patch-status',
        status: status(computer, 'Terminating', 'Deleted', 'Deleting only Computer Pod and Service; Project storage is untouched'),
      });
    } else {
      actions.push({ kind: 'remove-finalizer' });
    }
    return { actions };
  }

  if (!hasFinalizer(computer)) actions.push({ kind: 'add-finalizer' });

  if (desiredState === 'Deleted') {
    const problem = childProblem(state, uid);
    if (problem) return conflictResult(state, 'Terminating', problem, actions);
    actions.push(...cleanupActions(state, true));
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Terminating', 'Deleted', 'Computer Pod and Service removed; Project worktree retained'),
    });
    return { actions };
  }

  if (desiredState === 'Stopped') {
    const problem = childProblem(state, uid);
    if (problem) return conflictResult(state, 'Stopped', problem, actions);
    if (state.pod.exists) actions.push({ kind: 'delete-pod' });
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Stopped', 'Stopped', state.pod.exists ? 'Deleting Pod; Service and Project worktree retained' : 'Computer is stopped'),
    });
    return { actions };
  }

  const validationErrors = validateComputerSpec(spec);
  if (validationErrors.length > 0) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'InvalidSpec', validationErrors.join('; ')),
    });
    return { actions };
  }

  if (computer.status?.identity && spec && !sameIdentity(computer.status.identity, computerIdentity(spec))) {
    const problem = childProblem(state, uid);
    if (problem) return conflictResult(state, 'Failed', problem, actions);
    actions.push(...cleanupActions(state, true));
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'ImmutableFieldChanged', 'Computer project/user/task/worktree/subPath identity is immutable'),
    });
    return { actions };
  }

  if (!computerClass) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'ClassNotFound', `ComputerClass "${spec?.classRef ?? ''}" not found`),
    });
    return { actions };
  }
  if (!project || project.metadata?.deletionTimestamp !== undefined || project.metadata?.name !== spec?.projectRef) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'ProjectNotFound', `Project "${spec?.projectRef ?? ''}" not found, mismatched or deleting`),
    });
    return { actions };
  }
  if (isSecondWriter(state)) {
    const problem = childProblem(state, uid);
    if (problem) return conflictResult(state, 'Failed', problem, actions);
    actions.push(...cleanupActions(state, true));
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'WriterConflict', 'Another Computer is the deterministic writer for this worktree'),
    });
    return { actions };
  }

  const projectUid = project.metadata?.uid ?? '';
  if (!state.projectPvc.exists || state.projectPvc.phase !== 'Bound') {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Pending', 'ProjectStoragePending', 'Project RWX PVC is not Bound'),
    });
    return { actions };
  }
  if (state.projectPvc.accessModes?.includes('ReadWriteMany') !== true) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'StorageConflict', 'Project PVC is not ReadWriteMany; resource quarantined'),
    });
    return { actions };
  }
  const storageProblem = ownershipProblem(state.projectPvc, projectUid, PROJECT_KIND);
  if (storageProblem) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', storageProblem === 'ambiguous' ? 'AmbiguousOwner' : 'OwnerConflict', ownershipMessage('Project PVC', projectPvcName(project), storageProblem)),
    });
    return { actions };
  }

  const problem = childProblem(state, uid);
  if (problem) return conflictResult(state, 'Failed', problem, actions);

  const lastActivityMs = Date.parse(authenticatedActivityAt(computer) ?? '');
  if (state.nowMs !== undefined && Number.isFinite(lastActivityMs) && state.nowMs - lastActivityMs >= IDLE_TIMEOUT_MS) {
    actions.push({ kind: 'stop-computer' });
    if (state.pod.exists) actions.push({ kind: 'delete-pod' });
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Stopped', 'IdleTimeout', 'Computer stopped after 60 minutes without activity; Project worktree retained'),
    });
    return { actions };
  }

  const name = childName(uid);
  const labels = commonLabels(uid);
  if (state.activityIdentity && !state.activityIdentity.exists) {
    actions.push({
      kind: 'create-activity-identity',
      identity: {
        serviceAccountName: activityIdentityName(uid),
        roleName: activityIdentityName(uid),
        roleBindingName: activityIdentityName(uid),
        computerName: computer.metadata?.name ?? '',
        namespace,
        ownerRef: ownerRef(computer),
      },
    });
  }
  if (!state.service.exists) {
    actions.push({
      kind: 'create-service',
      service: {
        name,
        namespace,
        labels,
        selector: { [COMPUTER_UID_LABEL]: uid },
        ownerRef: ownerRef(computer),
      },
    });
  }

  const desiredPod = desiredPodSpec(computer, computerClass, project);
  if (!state.pod.exists) {
    actions.push({ kind: 'create-pod', pod: desiredPod });
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Pending', 'Pending', 'Pod not yet created'),
    });
    return { actions };
  }
  if (state.pod.digest !== desiredPod.digest) {
    actions.push({ kind: 'delete-pod' });
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Pending', 'PodSpecDrift', 'Recreating Pod because its desired-state digest changed'),
    });
    return { actions };
  }
  if (state.pod.deletionTimestamp) {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Pending', 'Pending', 'Pod is terminating', false, name),
    });
  } else if (state.pod.phase === 'Running' && state.pod.readyConditionStatus === 'True') {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Ready', 'Ready', 'Pod is ready', true, name, endpoint(uid, namespace)),
    });
  } else if (state.pod.phase === 'Failed') {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Failed', 'PodFailed', 'Pod entered Failed phase', false, name),
    });
  } else {
    actions.push({
      kind: 'patch-status',
      status: status(computer, 'Pending', 'Pending', 'Pod not yet ready', false, name),
    });
  }
  return { actions };
}
