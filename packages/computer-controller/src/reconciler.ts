import {
  type Computer,
  type ComputerClass,
  type ComputerCondition,
  type ComputerStatus,
  type DesiredState,
  type Phase,
  type ReclaimPolicy,
  API_VERSION,
  COMPUTER_KIND,
  COMPUTER_UID_LABEL,
  FINALIZER,
  PART_OF_LABEL,
  PART_OF_VALUE,
} from './types.js';

export interface K8sClient {
  createPvc(spec: PvcSpec): Promise<void>;
  createService(spec: ServiceSpec): Promise<void>;
  createPod(spec: PodSpec): Promise<void>;
  deletePod(name: string, namespace: string): Promise<void>;
  deleteService(name: string, namespace: string): Promise<void>;
  deletePvc(name: string, namespace: string): Promise<void>;
  patchPvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void>;
  removePvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void>;
  patchComputerStatus(name: string, namespace: string, status: unknown): Promise<void>;
  addFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
  removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
}

export type Action =
  | { kind: 'create-pvc'; pvc: PvcSpec }
  | { kind: 'create-service'; service: ServiceSpec }
  | { kind: 'create-pod'; pod: PodSpec }
  | { kind: 'delete-pod' }
  | { kind: 'delete-service' }
  | { kind: 'delete-pvc' }
  | { kind: 'patch-pvc-owner-ref'; ownerRef: OwnerRefSpec }
  | { kind: 'remove-pvc-owner-ref'; ownerRef: OwnerRefSpec }
  | { kind: 'patch-status'; status: ComputerStatus }
  | { kind: 'add-finalizer' }
  | { kind: 'remove-finalizer' };

export interface PvcSpec {
  name: string;
  namespace: string;
  size: string;
  storageClassName?: string;
  labels: Record<string, string>;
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
  labels: Record<string, string>;
  ownerRef: OwnerRefSpec;
  gatewayTokenHash: string;
}

export interface OwnerRefSpec {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller: boolean;
  blockOwnerDeletion: boolean;
}

export interface ChildResourceMeta {
  exists: boolean;
  controllerOwnerUid?: string;
}

export interface ObservedChildPod {
  exists: boolean;
  controllerOwnerUid?: string;
  phase?: string;
  readyConditionStatus?: string;
  deletionTimestamp?: string;
  image?: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  gatewayTokenHash?: string;
  claimName?: string;
}

export interface ObservedChildService {
  exists: boolean;
  controllerOwnerUid?: string;
  selector?: Record<string, string>;
  port?: number;
}

export interface ObservedChildPvc {
  exists: boolean;
  controllerOwnerUid?: string;
  hasOurOwnerRef?: boolean;
}

export interface ObservedState {
  computer: Computer;
  computerClass: ComputerClass | null;
  pod: ObservedChildPod;
  service: ObservedChildService;
  pvc: ObservedChildPvc;
}

export interface ReconcileResult {
  actions: Action[];
}

function nowISO(): string {
  return new Date().toISOString();
}

function condition(
  status: 'True' | 'False' | 'Unknown',
  reason: string,
  message: string,
  observedGeneration?: number,
): ComputerCondition {
  return {
    type: 'Ready',
    status,
    lastTransitionTime: nowISO(),
    reason,
    message,
    ...(observedGeneration !== undefined ? { observedGeneration } : {}),
  };
}

function status(
  phase: Phase,
  cond: ComputerCondition,
  observedGeneration?: number,
  podName?: string,
  endpoint?: string,
): ComputerStatus {
  const s: ComputerStatus = {
    phase,
    conditions: [cond],
  };
  if (observedGeneration !== undefined) s.observedGeneration = observedGeneration;
  if (podName !== undefined) s.podName = podName;
  if (endpoint !== undefined) s.endpoint = endpoint;
  return s;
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

function generation(computer: Computer): number | undefined {
  return computer.metadata?.generation;
}

function hasFinalizer(computer: Computer): boolean {
  return (computer.metadata?.finalizers ?? []).includes(FINALIZER);
}

function isDeleted(computer: Computer): boolean {
  return computer.metadata?.deletionTimestamp !== undefined;
}

function desiredPodSpec(
  computer: Computer,
  computerClass: ComputerClass,
): { image: string; resources?: { requests?: Record<string, string>; limits?: Record<string, string> }; runtimeClassName?: string; gatewayTokenHash: string; claimName: string } {
  return {
    image: computerClass.spec?.image ?? '',
    resources: computerClass.spec?.resources,
    runtimeClassName: computerClass.spec?.runtimeClassName,
    gatewayTokenHash: computer.spec?.gatewayTokenHash ?? '',
    claimName: computer.spec?.persistence?.claimName ?? '',
  };
}

function desiredServiceSelector(uid: string): Record<string, string> {
  return { [COMPUTER_UID_LABEL]: uid };
}

function isOwnedByUs(controllerOwnerUid: string | undefined, uid: string): boolean {
  return controllerOwnerUid === uid;
}

function isForeignOrUnowned(controllerOwnerUid: string | undefined, uid: string): boolean {
  return controllerOwnerUid !== undefined && controllerOwnerUid !== uid;
}

export function reconcile(state: ObservedState): ReconcileResult {
  const { computer, computerClass } = state;
  const spec = computer.spec;
  const uid = computer.metadata?.uid ?? '';
  const namespace = computer.metadata?.namespace ?? 'default';
  const gen = generation(computer);
  const deleted = isDeleted(computer);
  const desiredState: DesiredState = deleted ? 'Deleted' : (spec?.desiredState ?? 'Running');
  const actions: Action[] = [];

  if (deleted && !hasFinalizer(computer)) {
    return { actions };
  }

  if (deleted && hasFinalizer(computer)) {
    const cleanup = doCleanup(state, uid, namespace, gen);
    actions.push(...cleanup);
    return { actions };
  }

  if (!deleted && !hasFinalizer(computer)) {
    actions.push({ kind: 'add-finalizer' });
  }

  if (!computerClass && desiredState === 'Running') {
    const cond = condition('False', 'ClassNotFound', `ComputerClass "${spec?.classRef ?? ''}" not found`);
    actions.push({
      kind: 'patch-status',
      status: status('Failed', cond, gen),
    });
    return { actions };
  }

  const reclaimPolicy: ReclaimPolicy = computerClass?.spec?.persistence?.reclaimPolicy ?? 'Retain';

  switch (desiredState) {
    case 'Running':
      actions.push(...reconcileRunning(state, computerClass!, uid, namespace, gen));
      break;
    case 'Stopped':
      actions.push(...reconcileStopped(state, uid, namespace, gen));
      break;
    case 'Deleted':
      actions.push(...reconcileDeleted(state, reclaimPolicy, uid, namespace, gen));
      break;
  }

  return { actions };
}

function reconcileRunning(
  state: ObservedState,
  computerClass: ComputerClass,
  uid: string,
  namespace: string,
  gen: number | undefined,
): Action[] {
  const actions: Action[] = [];
  const spec = state.computer.spec!;
  const clsSpec = computerClass.spec!;
  const name = childName(uid);
  const labels = commonLabels(uid);
  const or = ownerRef(state.computer);

  if (!state.pvc.exists) {
    actions.push({
      kind: 'create-pvc',
      pvc: {
        name: spec.persistence.claimName,
        namespace,
        size: clsSpec.persistence.size,
        storageClassName: clsSpec.persistence.storageClassName,
        labels,
        ownerRef: or,
      },
    });
  } else {
    if (state.pvc.controllerOwnerUid && state.pvc.controllerOwnerUid !== uid) {
      const cond = condition('False', 'OwnerConflict', `PVC ${spec.persistence.claimName} is owned by a different controller (UID ${state.pvc.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
    if (!state.pvc.controllerOwnerUid && !state.pvc.hasOurOwnerRef) {
      actions.push({
        kind: 'patch-pvc-owner-ref',
        ownerRef: or,
      });
    }
  }

  if (!state.service.exists) {
    actions.push({
      kind: 'create-service',
      service: {
        name,
        namespace,
        labels,
        selector: desiredServiceSelector(uid),
        ownerRef: or,
      },
    });
  } else {
    if (isForeignOrUnowned(state.service.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Service ${name} is owned by a different controller (UID ${state.service.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
    if (state.service.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', `Service ${name} is unowned`);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
  }

  if (!state.pod.exists) {
    actions.push({
      kind: 'create-pod',
      pod: {
        name,
        namespace,
        image: clsSpec.image,
        resources: clsSpec.resources,
        runtimeClassName: clsSpec.runtimeClassName,
        claimName: spec.persistence.claimName,
        labels,
        ownerRef: or,
        gatewayTokenHash: spec.gatewayTokenHash,
      },
    });
  } else {
    if (isForeignOrUnowned(state.pod.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Pod ${name} is owned by a different controller (UID ${state.pod.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
    if (state.pod.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', `Pod ${name} is unowned`);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
    if (state.pod.controllerOwnerUid === uid) {
      const desired = desiredPodSpec(state.computer, computerClass);
      const drifted =
        state.pod.image !== desired.image ||
        state.pod.runtimeClassName !== desired.runtimeClassName ||
        state.pod.gatewayTokenHash !== desired.gatewayTokenHash ||
        state.pod.claimName !== desired.claimName ||
        JSON.stringify(state.pod.resources) !== JSON.stringify(desired.resources);

      if (drifted) {
        actions.push({ kind: 'delete-pod' });
        const cond = condition('False', 'Pending', 'Recreating pod due to spec drift', gen);
        actions.push({
          kind: 'patch-status',
          status: status('Pending', cond, gen),
        });
        return actions;
      }
    }
  }

  if (!state.pod.exists) {
    const cond = condition('False', 'Pending', 'Pod not yet created', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Pending', cond, gen),
    });
  } else if (state.pod.deletionTimestamp) {
    const cond = condition('False', 'Pending', 'Pod is terminating', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Pending', cond, gen),
    });
  } else if (state.pod.phase === 'Running' && state.pod.readyConditionStatus === 'True') {
    const cond = condition('True', 'Ready', 'Pod is ready', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Ready', cond, gen, name, endpoint(uid, namespace)),
    });
  } else if (state.pod.phase === 'Failed') {
    const cond = condition('False', 'PodFailed', 'Pod entered Failed phase', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Failed', cond, gen, name),
    });
  } else {
    const cond = condition('False', 'Pending', 'Pod not yet ready', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Pending', cond, gen, name),
    });
  }

  return actions;
}

function reconcileStopped(
  state: ObservedState,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): Action[] {
  const actions: Action[] = [];

  if (state.pod.exists) {
    if (isForeignOrUnowned(state.pod.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Pod is owned by a different controller (UID ${state.pod.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Stopped', cond, gen),
      });
      return actions;
    }
    if (state.pod.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', 'Pod is unowned');
      actions.push({
        kind: 'patch-status',
        status: status('Stopped', cond, gen),
      });
      return actions;
    }
    actions.push({ kind: 'delete-pod' });
  }

  if (state.service.exists) {
    if (isForeignOrUnowned(state.service.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Service is owned by a different controller (UID ${state.service.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Stopped', cond, gen),
      });
      return actions;
    }
    if (state.service.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', 'Service is unowned');
      actions.push({
        kind: 'patch-status',
        status: status('Stopped', cond, gen),
      });
      return actions;
    }
  }

  if (state.pod.exists) {
    const cond = condition('False', 'Stopped', 'Deleting pod', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Stopped', cond, gen),
    });
    return actions;
  }

  const cond = condition('False', 'Stopped', 'Computer is stopped', gen);
  actions.push({
    kind: 'patch-status',
    status: status('Stopped', cond, gen),
  });

  return actions;
}

function reconcileDeleted(
  state: ObservedState,
  reclaimPolicy: ReclaimPolicy,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): Action[] {
  const actions: Action[] = [];

  if (state.pod.exists) {
    if (isForeignOrUnowned(state.pod.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Pod is owned by a different controller (UID ${state.pod.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Terminating', cond, gen),
      });
      return actions;
    }
    if (state.pod.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', 'Pod is unowned');
      actions.push({
        kind: 'patch-status',
        status: status('Terminating', cond, gen),
      });
      return actions;
    }
    actions.push({ kind: 'delete-pod' });
  }

  if (state.service.exists) {
    if (isForeignOrUnowned(state.service.controllerOwnerUid, uid)) {
      const cond = condition('False', 'OwnerConflict', `Service is owned by a different controller (UID ${state.service.controllerOwnerUid})`);
      actions.push({
        kind: 'patch-status',
        status: status('Terminating', cond, gen),
      });
      return actions;
    }
    if (state.service.controllerOwnerUid === undefined) {
      const cond = condition('False', 'OwnerConflict', 'Service is unowned');
      actions.push({
        kind: 'patch-status',
        status: status('Terminating', cond, gen),
      });
      return actions;
    }
    actions.push({ kind: 'delete-service' });
  }

  if (state.pvc.exists) {
    if (reclaimPolicy === 'Delete') {
      if (state.pvc.hasOurOwnerRef) {
        actions.push({ kind: 'delete-pvc' });
      }
    } else {
      if (state.pvc.hasOurOwnerRef) {
        actions.push({ kind: 'remove-pvc-owner-ref', ownerRef: ownerRef(state.computer) });
      }
    }
  }

  const childrenBlocking =
    state.pod.exists || state.service.exists ||
    (reclaimPolicy === 'Delete' && state.pvc.exists);

  if (childrenBlocking) {
    const cond = condition('False', 'Deleted', 'Cleaning up children', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Terminating', cond, gen),
    });
    return actions;
  }

  const cond = condition('False', 'Deleted', 'Computer fully terminated', gen);
  actions.push({
    kind: 'patch-status',
    status: status('Terminating', cond, gen),
  });

  return actions;
}

function doCleanup(
  state: ObservedState,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): Action[] {
  const actions: Action[] = [];

  if (state.pod.exists) {
    if (isOwnedByUs(state.pod.controllerOwnerUid, uid)) {
      actions.push({ kind: 'delete-pod' });
    }
  }

  if (state.service.exists) {
    if (isOwnedByUs(state.service.controllerOwnerUid, uid)) {
      actions.push({ kind: 'delete-service' });
    }
  }

  if (state.pvc.exists && state.pvc.hasOurOwnerRef) {
    const reclaimPolicy: ReclaimPolicy =
      state.computerClass?.spec?.persistence?.reclaimPolicy ?? 'Retain';
    if (reclaimPolicy === 'Delete') {
      actions.push({ kind: 'delete-pvc' });
    } else {
      actions.push({ kind: 'remove-pvc-owner-ref', ownerRef: ownerRef(state.computer) });
    }
  }

  const childrenBlocking =
    (state.pod.exists && isOwnedByUs(state.pod.controllerOwnerUid, uid)) ||
    (state.service.exists && isOwnedByUs(state.service.controllerOwnerUid, uid)) ||
    (state.pvc.exists && state.pvc.hasOurOwnerRef);

  if (childrenBlocking) {
    const cond = condition('False', 'Deleted', 'Cleaning up children', gen);
    actions.push({
      kind: 'patch-status',
      status: status('Terminating', cond, gen),
    });
    return actions;
  }

  actions.push({ kind: 'remove-finalizer' });

  return actions;
}