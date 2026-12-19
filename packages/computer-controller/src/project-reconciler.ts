import {
  type Project,
  type ProjectCondition,
  type ProjectPhase,
  type ProjectStatus,
  API_VERSION,
  PART_OF_LABEL,
  PART_OF_VALUE,
  PROJECT_FINALIZER,
  PROJECT_KIND,
  PROJECT_UID_LABEL,
} from './types.js';
import { hasOwnerReference, ownershipProblem, type ObservedOwnership } from './ownership.js';

export interface ProjectK8sClient {
  createProjectPvc(spec: ProjectPvcSpec): Promise<void>;
  detachProjectPvcOwnerRef(name: string, namespace: string, ownerRef: ProjectOwnerRefSpec): Promise<void>;
  patchProjectStatus(name: string, namespace: string, status: ProjectStatus): Promise<void>;
  addProjectFinalizer(name: string, namespace: string): Promise<void>;
  removeProjectFinalizer(name: string, namespace: string): Promise<void>;
}

export type ProjectAction =
  | { kind: 'create-pvc'; pvc: ProjectPvcSpec }
  | { kind: 'detach-pvc-owner-ref'; ownerRef: ProjectOwnerRefSpec }
  | { kind: 'patch-status'; status: ProjectStatus }
  | { kind: 'add-finalizer' }
  | { kind: 'remove-finalizer' };

export interface ProjectPvcSpec {
  name: string;
  namespace: string;
  size: string;
  storageClassName: string;
  accessModes: ['ReadWriteMany'];
  labels: Record<string, string>;
  ownerRef: ProjectOwnerRefSpec;
}

export interface ProjectOwnerRefSpec {
  apiVersion: string;
  kind: 'Project';
  name: string;
  uid: string;
  controller: true;
  blockOwnerDeletion: true;
}

export interface ObservedProjectPvc extends ObservedOwnership {
  exists: boolean;
  phase?: string;
  accessModes?: string[];
}

export interface ObservedProjectState {
  project: Project;
  pvc: ObservedProjectPvc;
}

export function projectPvcName(project: Project): string {
  return `project-${project.metadata?.uid ?? ''}`;
}

function ownerRef(project: Project): ProjectOwnerRefSpec {
  return {
    apiVersion: API_VERSION,
    kind: PROJECT_KIND,
    name: project.metadata?.name ?? '',
    uid: project.metadata?.uid ?? '',
    controller: true,
    blockOwnerDeletion: true,
  };
}

function hasFinalizer(project: Project): boolean {
  return (project.metadata?.finalizers ?? []).includes(PROJECT_FINALIZER);
}

function condition(
  project: Project,
  status: 'true' | 'false' | 'Unknown',
  reason: string,
  message: string,
): ProjectCondition {
  return {
    type: 'StorageReady',
    status,
    reason,
    message,
    observedGeneration: project.metadata?.generation,
    lastTransitionTime: new Date().toISOString(),
  };
}

function status(
  project: Project,
  phase: ProjectPhase,
  reason: string,
  message: string,
  ready = false,
): ProjectStatus {
  return {
    phase,
    claimName: projectPvcName(project),
    observedGeneration: project.metadata?.generation,
    conditions: [condition(project, ready ? 'true' : 'false', reason, message)],
  };
}

function conflictStatus(project: Project, problem: string): ProjectStatus {
  return status(
    project,
    'Failed',
    problem === 'ambiguous' ? 'AmbiguousOwner' : 'OwnerConflict',
    `Project PVC ${projectPvcName(project)} is ${problem}; resource quarantined`,
  );
}

export function reconcileProject(state: ObservedProjectState): { actions: ProjectAction[] } {
  const { project, pvc } = state;
  const uid = project.metadata?.uid ?? '';
  const namespace = project.metadata?.namespace ?? 'default';
  const deleting = project.metadata?.deletionTimestamp !== undefined;
  const actions: ProjectAction[] = [];

  if (deleting && !hasFinalizer(project)) return { actions };

  if (deleting) {
    if (pvc.exists) {
      const problem = ownershipProblem(pvc, uid, PROJECT_KIND);
      const retained = problem === 'unowned' &&
        (pvc.ownerReferences ?? []).length === 0 &&
        project.status?.conditions[0]?.reason === 'RetainingStorage';
      if (retained) {
        actions.push({ kind: 'remove-finalizer' });
        return { actions };
      }
      if (problem) {
        actions.push({ kind: 'patch-status', status: conflictStatus(project, problem) });
        return { actions };
      }
      actions.push({ kind: 'detach-pvc-owner-ref', ownerRef: ownerRef(project) });
      actions.push({
        kind: 'patch-status',
        status: status(project, 'Terminating', 'RetainingStorage', 'Detaching Project owner reference; PVC and PV are retained'),
      });
      return { actions };
    }
    if (project.status?.phase === 'Ready') {
      actions.push({
        kind: 'patch-status',
        status: status(project, 'Failed', 'StorageMissing', 'Previously ready Project PVC is missing; resource quarantined'),
      });
      return { actions };
    }
    actions.push({ kind: 'remove-finalizer' });
    return { actions };
  }

  if (!hasFinalizer(project)) actions.push({ kind: 'add-finalizer' });

  if (!project.spec?.storage.size || !project.spec.storage.storageClassName || project.spec.persistence.reclaimPolicy !== 'Retain') {
    actions.push({
      kind: 'patch-status',
      status: status(project, 'Failed', 'InvalidSpec', 'Project requires storage size, storageClassName and reclaimPolicy Retain'),
    });
    return { actions };
  }

  if (!pvc.exists) {
    actions.push({
      kind: 'create-pvc',
      pvc: {
        name: projectPvcName(project),
        namespace,
        size: project.spec.storage.size,
        storageClassName: project.spec.storage.storageClassName,
        accessModes: ['ReadWriteMany'],
        labels: {
          [PART_OF_LABEL]: PART_OF_VALUE,
          [PROJECT_UID_LABEL]: uid,
        },
        ownerRef: ownerRef(project),
      },
    });
    actions.push({
      kind: 'patch-status',
      status: status(project, 'Pending', 'StoragePending', 'Project RWX PVC not yet created'),
    });
    return { actions };
  }

  const problem = ownershipProblem(pvc, uid, PROJECT_KIND);
  if (problem) {
    actions.push({ kind: 'patch-status', status: conflictStatus(project, problem) });
    return { actions };
  }
  if (!hasOwnerReference(pvc, uid, PROJECT_KIND) || pvc.accessModes?.includes('ReadWriteMany') !== true) {
    actions.push({
      kind: 'patch-status',
      status: status(project, 'Failed', 'StorageConflict', 'Project PVC must be owned by Project and use ReadWriteMany; resource quarantined'),
    });
    return { actions };
  }
  if (pvc.phase !== 'Bound') {
    actions.push({
      kind: 'patch-status',
      status: status(project, 'Pending', 'StoragePending', 'Project RWX PVC is not Bound'),
    });
    return { actions };
  }

  actions.push({
    kind: 'patch-status',
    status: status(project, 'Ready', 'StorageReady', 'Project RWX PVC is Bound', true),
  });
  return { actions };
}
