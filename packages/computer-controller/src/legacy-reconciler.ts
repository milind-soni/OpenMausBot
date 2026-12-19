import {
  type Computer,
  type ComputerClass,
  type ComputerClassSpec,
  type ComputerCondition,
  type ComputerStatus,
  type DesiredState,
  type PersistenceMode,
  type Phase,
  type ReclaimPolicy,
  type S3PersistenceSpec,
  API_VERSION,
  COMPUTER_KIND,
  COMPUTER_UID_LABEL,
  FINALIZER,
  PART_OF_LABEL,
  PART_OF_VALUE,
} from './types.js';

export interface LegacyK8sClient {
  createPvc(spec: LegacyPvcSpec): Promise<void>;
  createService(spec: LegacyServiceSpec): Promise<void>;
  createPod(spec: LegacyPodSpec): Promise<void>;
  deletePod(name: string, namespace: string): Promise<void>;
  deleteService(name: string, namespace: string): Promise<void>;
  deletePvc(name: string, namespace: string): Promise<void>;
  patchPvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void>;
  removePvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void>;
  patchComputerStatus(name: string, namespace: string, status: unknown): Promise<void>;
  addFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
  removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void>;
}

export type LegacyAction =
  | { kind: 'create-pvc'; pvc: LegacyPvcSpec }
  | { kind: 'create-service'; service: LegacyServiceSpec }
  | { kind: 'create-pod'; pod: LegacyPodSpec }
  | { kind: 'delete-pod' }
  | { kind: 'delete-service' }
  | { kind: 'delete-pvc' }
  | { kind: 'patch-pvc-owner-ref'; ownerRef: OwnerRefSpec }
  | { kind: 'remove-pvc-owner-ref'; ownerRef: OwnerRefSpec }
  | { kind: 'patch-status'; status: ComputerStatus }
  | { kind: 'add-finalizer' }
  | { kind: 'remove-finalizer' };

export interface LegacyPvcSpec {
  name: string;
  namespace: string;
  size: string;
  storageClassName?: string;
  labels: Record<string, string>;
  ownerRef: OwnerRefSpec;
}

export interface LegacyServiceSpec {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  selector: Record<string, string>;
  ownerRef: OwnerRefSpec;
}

export interface S3PodEnv {
  bucket: string;
  prefix: string;
  region: string;
  syncIntervalSeconds: number;
  snapshotRetention: number;
  maxArchiveBytes: number;
  computerUid: string;
}

export interface LegacyPodSpec {
  name: string;
  namespace: string;
  image: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  claimName: string;
  labels: Record<string, string>;
  ownerRef: OwnerRefSpec;
  gatewayTokenHash: string;
  /** S3 mode fields - set when persistence mode is S3 */
  persistenceMode?: PersistenceMode;
  s3Env?: S3PodEnv;
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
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
  /** S3 observed fields */
  persistenceMode?: PersistenceMode;
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
  s3EnvBucket?: string;
  s3EnvPrefix?: string;
  s3EnvRegion?: string;
  s3EnvSyncIntervalSeconds?: number;
  s3EnvSnapshotRetention?: number;
  s3EnvMaxArchiveBytes?: number;
  s3EnvComputerUid?: string;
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

export interface LegacyObservedState {
  computer: Computer;
  computerClass: ComputerClass | null;
  pod: ObservedChildPod;
  service: ObservedChildService;
  pvc: ObservedChildPvc;
}

export interface LegacyReconcileResult {
  actions: LegacyAction[];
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
    status: status === 'True' ? 'true' : status === 'False' ? 'false' : 'Unknown',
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

function persistenceMode(classSpec: ComputerClassSpec | undefined): PersistenceMode {
  return classSpec?.persistence?.mode ?? 'PVC';
}

function isS3Mode(classSpec: ComputerClassSpec | undefined): boolean {
  return persistenceMode(classSpec) === 'S3';
}

function s3Config(classSpec: ComputerClassSpec | undefined): S3PersistenceSpec | undefined {
  return classSpec?.persistence?.s3;
}

function validateS3Config(s3: S3PersistenceSpec | undefined): string | null {
  if (!s3) return 'S3 persistence requires spec.persistence.s3 configuration';
  if (!s3.bucket) return 'spec.persistence.s3.bucket is required';
  if (!s3.prefix) return 'spec.persistence.s3.prefix is required';
  if (!s3.region) return 'spec.persistence.s3.region is required';
  if (!s3.serviceAccountName) return 'spec.persistence.s3.serviceAccountName is required';
  if (s3.syncIntervalSeconds !== undefined && (s3.syncIntervalSeconds < 10 || s3.syncIntervalSeconds > 3600)) {
    return 'spec.persistence.s3.syncIntervalSeconds must be between 10 and 3600';
  }
  if (s3.snapshotRetention !== undefined && (s3.snapshotRetention < 1 || s3.snapshotRetention > 365)) {
    return 'spec.persistence.s3.snapshotRetention must be between 1 and 365';
  }
  if (s3.maxArchiveBytes !== undefined && (s3.maxArchiveBytes < 1048576 || s3.maxArchiveBytes > 10737418240)) {
    return 'spec.persistence.s3.maxArchiveBytes must be between 1MB and 10GB';
  }
  return null;
}

function desiredPodSpec(
  computer: Computer,
  computerClass: ComputerClass,
): {
  image: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  gatewayTokenHash: string;
  claimName: string;
  persistenceMode?: PersistenceMode;
  s3Env?: S3PodEnv;
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
} {
  const clsSpec = computerClass.spec;
  const mode = persistenceMode(clsSpec);
  const uid = computer.metadata?.uid ?? '';
  const result: ReturnType<typeof desiredPodSpec> = {
    image: clsSpec?.image ?? '',
    resources: clsSpec?.resources,
    runtimeClassName: clsSpec?.runtimeClassName,
    gatewayTokenHash: computer.spec?.gatewayTokenHash ?? '',
    claimName: computer.spec?.persistence?.claimName ?? '',
    persistenceMode: mode,
  };

  if (mode === 'S3') {
    const s3 = s3Config(clsSpec);
    if (s3) {
      result.s3Env = {
        bucket: s3.bucket,
        prefix: s3.prefix,
        region: s3.region,
        syncIntervalSeconds: s3.syncIntervalSeconds ?? 300,
        snapshotRetention: s3.snapshotRetention ?? 3,
        maxArchiveBytes: s3.maxArchiveBytes ?? 1073741824,
        computerUid: uid,
      };
      result.serviceAccountName = s3.serviceAccountName;
      result.automountServiceAccountToken = true;
    }
  }

  return result;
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

export function reconcileLegacy(state: LegacyObservedState): LegacyReconcileResult {
  const { computer, computerClass } = state;
  const spec = computer.spec;
  const uid = computer.metadata?.uid ?? '';
  const namespace = computer.metadata?.namespace ?? 'default';
  const gen = generation(computer);
  const deleted = isDeleted(computer);
  const desiredState: DesiredState = deleted ? 'Deleted' : (spec?.desiredState ?? 'Running');
  const actions: LegacyAction[] = [];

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
  state: LegacyObservedState,
  computerClass: ComputerClass,
  uid: string,
  namespace: string,
  gen: number | undefined,
): LegacyAction[] {
  const actions: LegacyAction[] = [];
  const spec = state.computer.spec!;
  const clsSpec = computerClass.spec!;
  const name = childName(uid);
  const labels = commonLabels(uid);
  const or = ownerRef(state.computer);
  const s3 = isS3Mode(clsSpec);

  if (s3) {
    // Validate S3 config before proceeding
    const validationError = validateS3Config(clsSpec.persistence!.s3);
    if (validationError) {
      const cond = condition('False', 'InvalidS3Config', validationError, gen);
      actions.push({
        kind: 'patch-status',
        status: status('Failed', cond, gen),
      });
      return actions;
    }
  } else {
    // PVC mode: existing behavior unchanged
    if (!state.pvc.exists) {
      actions.push({
        kind: 'create-pvc',
        pvc: {
          name: spec.persistence!.claimName,
          namespace,
          size: clsSpec.persistence!.size,
          storageClassName: clsSpec.persistence!.storageClassName,
          labels,
          ownerRef: or,
        },
      });
    } else {
      if (state.pvc.controllerOwnerUid && state.pvc.controllerOwnerUid !== uid) {
        const cond = condition('False', 'OwnerConflict', `PVC ${spec.persistence!.claimName} is owned by a different controller (UID ${state.pvc.controllerOwnerUid})`);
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
    const podSpec: LegacyPodSpec = {
      name,
      namespace,
      image: clsSpec.image,
      resources: clsSpec.resources,
      runtimeClassName: clsSpec.runtimeClassName,
      claimName: spec.persistence!.claimName,
      labels,
      ownerRef: or,
      gatewayTokenHash: spec.gatewayTokenHash,
    };

    if (s3) {
      const s3cfg = clsSpec.persistence!.s3!;
      podSpec.persistenceMode = 'S3';
      podSpec.s3Env = {
        bucket: s3cfg.bucket,
        prefix: s3cfg.prefix,
        region: s3cfg.region,
        syncIntervalSeconds: s3cfg.syncIntervalSeconds ?? 300,
        snapshotRetention: s3cfg.snapshotRetention ?? 3,
        maxArchiveBytes: s3cfg.maxArchiveBytes ?? 1073741824,
        computerUid: uid,
      };
      podSpec.serviceAccountName = s3cfg.serviceAccountName;
      podSpec.automountServiceAccountToken = true;
    }

    actions.push({
      kind: 'create-pod',
      pod: podSpec,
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
      // Treat undefined persistenceMode (old pod without the field) as PVC for drift comparison
      const observedMode = state.pod.persistenceMode ?? 'PVC';
      const driftReasons = [
        state.pod.image !== desired.image && 'image',
        state.pod.runtimeClassName !== desired.runtimeClassName && 'runtimeClassName',
        state.pod.gatewayTokenHash !== desired.gatewayTokenHash && 'gatewayTokenHash',
        state.pod.claimName !== (desired.persistenceMode === 'S3' ? undefined : desired.claimName) && 'claimName',
        JSON.stringify(state.pod.resources) !== JSON.stringify(desired.resources) && 'resources',
        observedMode !== desired.persistenceMode && 'persistenceMode',
        (state.pod.serviceAccountName ?? 'default') !== (desired.serviceAccountName ?? 'default') && 'serviceAccountName',
        (state.pod.automountServiceAccountToken ?? false) !== (desired.automountServiceAccountToken ?? false) && 'automountServiceAccountToken',
        state.pod.s3EnvBucket !== desired.s3Env?.bucket && 's3EnvBucket',
        state.pod.s3EnvPrefix !== desired.s3Env?.prefix && 's3EnvPrefix',
        state.pod.s3EnvRegion !== desired.s3Env?.region && 's3EnvRegion',
        state.pod.s3EnvSyncIntervalSeconds !== desired.s3Env?.syncIntervalSeconds && 's3EnvSyncIntervalSeconds',
        state.pod.s3EnvSnapshotRetention !== desired.s3Env?.snapshotRetention && 's3EnvSnapshotRetention',
        state.pod.s3EnvMaxArchiveBytes !== desired.s3Env?.maxArchiveBytes && 's3EnvMaxArchiveBytes',
        state.pod.s3EnvComputerUid !== desired.s3Env?.computerUid && 's3EnvComputerUid',
      ].filter((reason): reason is string => typeof reason === 'string');

      if (driftReasons.length > 0) {
        actions.push({ kind: 'delete-pod' });
        const cond = condition('False', 'Pending', `Recreating pod due to spec drift: ${driftReasons.join(', ')}`, gen);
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
  state: LegacyObservedState,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): LegacyAction[] {
  const actions: LegacyAction[] = [];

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

  // S3 mode: no PVC actions in Stopped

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
  state: LegacyObservedState,
  reclaimPolicy: ReclaimPolicy,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): LegacyAction[] {
  const actions: LegacyAction[] = [];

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

  // S3 mode: no PVC actions in Deleted (PVC doesn't exist)
  // PVC mode: existing behavior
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
  state: LegacyObservedState,
  uid: string,
  _namespace: string,
  gen: number | undefined,
): LegacyAction[] {
  const actions: LegacyAction[] = [];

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

  // S3 mode: no PVC cleanup actions (PVC doesn't exist)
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