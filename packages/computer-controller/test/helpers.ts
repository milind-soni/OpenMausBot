import {
  type Computer,
  type ComputerClass,
  type ComputerSpec,
  type ComputerStatus,
  type Project,
  API_VERSION,
  COMPUTER_CLASS_KIND,
  COMPUTER_KIND,
  FINALIZER,
  PROJECT_FINALIZER,
  PROJECT_KIND,
} from '../src/types.js';
import type { ObservedState } from '../src/reconciler.js';
import type { ObservedProjectState } from '../src/project-reconciler.js';
import { commonGitSubPath, worktreeSubPath } from '../src/validation.js';

export const IMAGE = 'ghcr.io/openmausbot/desktop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const TOKEN_HASH = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

export function makeClass(overrides?: Partial<ComputerClass>): ComputerClass {
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_CLASS_KIND,
    metadata: { name: 'development', namespace: 'test-ns', uid: 'class-uid-1', generation: 1 },
    spec: {
      image: IMAGE,
      resources: {
        requests: { cpu: '2', memory: '4Gi' },
        limits: { cpu: '4', memory: '8Gi' },
      },
    },
    ...overrides,
  };
}

export function makeProject(overrides?: Partial<Project>): Project {
  return {
    apiVersion: API_VERSION,
    kind: PROJECT_KIND,
    metadata: {
      name: 'project-one',
      namespace: 'test-ns',
      uid: 'project-uid-1',
      generation: 1,
      creationTimestamp: new Date('2026-01-01T00:00:00Z'),
      finalizers: [PROJECT_FINALIZER],
    },
    spec: {
      entraGroupId: '00000000-0000-4000-8000-000000000001',
      storage: { size: '50Gi', storageClassName: 'efs-shared-system-team' },
      persistence: { reclaimPolicy: 'Retain' },
    },
    ...overrides,
  };
}

export function makeComputer(overrides?: Partial<Computer>): Computer {
  const spec: ComputerSpec = {
    classRef: 'development',
    projectRef: 'project-one',
    user: 'user-one',
    task: 'task-one',
    worktree: 'worktree-one',
    subPath: worktreeSubPath('user-one', 'task-one', 'worktree-one'),
    commonGitSubPath: commonGitSubPath('user-one'),
    desiredState: 'Running',
    gatewayTokenHash: TOKEN_HASH,
  };
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_KIND,
    metadata: {
      name: 'computer-one',
      namespace: 'test-ns',
      uid: 'computer-uid-1',
      generation: 1,
      creationTimestamp: new Date('2026-01-01T00:00:00Z'),
      finalizers: [FINALIZER],
    },
    spec,
    ...overrides,
  };
}

export function computerOwner(computer = makeComputer()) {
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_KIND,
    name: computer.metadata?.name,
    uid: computer.metadata?.uid,
    controller: true,
    blockOwnerDeletion: true,
  };
}

export function projectOwner(project = makeProject()) {
  return {
    apiVersion: API_VERSION,
    kind: PROJECT_KIND,
    name: project.metadata?.name,
    uid: project.metadata?.uid,
    controller: true,
    blockOwnerDeletion: true,
  };
}

export function boundProjectPvc(overrides?: Record<string, unknown>) {
  return {
    exists: true,
    phase: 'Bound',
    accessModes: ['ReadWriteMany'],
    ownerReferences: [projectOwner()],
    ...overrides,
  };
}

export function makeObservedState(overrides?: Partial<ObservedState>): ObservedState {
  return {
    computer: makeComputer(),
    computerClass: makeClass(),
    project: makeProject(),
    projectPvc: boundProjectPvc(),
    activityIdentity: { exists: true },
    peers: [],
    pod: { exists: false },
    service: { exists: false },
    nowMs: Date.parse('2026-01-01T00:30:00Z'),
    ...overrides,
  };
}

export function makeObservedProjectState(overrides?: Partial<ObservedProjectState>): ObservedProjectState {
  return {
    project: makeProject(),
    pvc: { exists: false },
    ...overrides,
  };
}

export function lastStatus(actions: { kind: string; status?: ComputerStatus }[]): ComputerStatus | undefined {
  const patches = actions.filter((action) => action.kind === 'patch-status');
  return patches[patches.length - 1]?.status;
}
