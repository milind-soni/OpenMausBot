import { describe, expect, it } from 'vitest';
import { reconcile, type Action, type PodSpec } from '../src/reconciler.js';
import { reconcileProject } from '../src/project-reconciler.js';
import { COMMON_GIT_MOUNT_PATH, WORKTREE_MOUNT_PATH } from '../src/types.js';
import { commonGitSubPath, computerIdentity, validateComputerSpec, validateComputerUpdate, worktreeSubPath } from '../src/validation.js';
import {
  IMAGE,
  boundProjectPvc,
  computerOwner,
  lastStatus,
  makeClass,
  makeComputer,
  makeObservedProjectState,
  makeObservedState,
  projectOwner,
} from './helpers.js';
import { FakeK8sClient } from './fake-client.js';

function podSpecFor(state = makeObservedState()): PodSpec {
  const action = reconcile(state).actions.find((candidate) => candidate.kind === 'create-pod');
  if (action?.kind !== 'create-pod') throw new Error('expected create-pod');
  return action.pod;
}

function ownedPod(extra?: Record<string, unknown>) {
  return {
    exists: true,
    ownerReferences: [computerOwner()],
    digest: podSpecFor().digest,
    phase: 'Running',
    readyConditionStatus: 'True',
    ...extra,
  };
}

function ownedService(extra?: Record<string, unknown>) {
  return { exists: true, ownerReferences: [computerOwner()], ...extra };
}

async function applyComputer(client: FakeK8sClient, actions: Action[]): Promise<void> {
  for (const action of actions) {
    switch (action.kind) {
      case 'create-service': await client.createService(action.service); break;
      case 'create-pod': await client.createPod(action.pod); break;
      case 'delete-pod': await client.deletePod('computer-computer-uid-1', 'test-ns'); break;
      case 'delete-service': await client.deleteService('computer-computer-uid-1', 'test-ns'); break;
      case 'stop-computer': await client.stopComputer('computer-one', 'test-ns'); break;
      case 'patch-status': await client.patchComputerStatus('computer-one', 'test-ns', action.status); break;
      case 'add-finalizer': await client.addFinalizer('computer-one', 'test-ns', 'mausbot.io/computer-cleanup'); break;
      case 'remove-finalizer': await client.removeFinalizer('computer-one', 'test-ns', 'mausbot.io/computer-cleanup'); break;
    }
  }
}

describe('Computer Pod and Service lifecycle', () => {
  it('creates only Pod and Service with two scoped Project subPath mounts', () => {
    const result = reconcile(makeObservedState());
    expect(result.actions.map((action) => action.kind)).toEqual(['create-service', 'create-pod', 'patch-status']);
    const pod = podSpecFor();
    expect(pod.claimName).toBe('project-project-uid-1');
    expect(pod.commonGitMountPath).toBe(COMMON_GIT_MOUNT_PATH);
    expect(pod.worktreeMountPath).toBe(WORKTREE_MOUNT_PATH);
    expect(pod.commonGitSubPath).toBe('users/user-one/common-git');
    expect(pod.worktreeSubPath).toBe('users/user-one/tasks/task-one/worktree-one');
    expect(pod.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('creates a per-Computer activity identity scoped to its status resource', () => {
    const result = reconcile(makeObservedState({ activityIdentity: { exists: false } }));
    expect(result.actions.map((action) => action.kind)).toEqual(['create-activity-identity', 'create-service', 'create-pod', 'patch-status']);
    const identity = result.actions.find((action) => action.kind === 'create-activity-identity');
    expect(identity).toMatchObject({
      identity: {
        serviceAccountName: 'computer-activity-computer-uid-1',
        roleName: 'computer-activity-computer-uid-1',
        roleBindingName: 'computer-activity-computer-uid-1',
        computerName: 'computer-one',
      },
    });
    expect(podSpecFor(makeObservedState({ activityIdentity: { exists: false } })).activityServiceAccountName).toBe('computer-activity-computer-uid-1');
  });

  it('stops only the Pod and retains Service and Project storage', () => {
    const computer = makeComputer({ spec: { ...makeComputer().spec!, desiredState: 'Stopped' } });
    const result = reconcile(makeObservedState({ computer, pod: ownedPod(), service: ownedService() }));
    expect(result.actions.map((action) => action.kind)).toEqual(['delete-pod', 'patch-status']);
    expect(lastStatus(result.actions)?.phase).toBe('Stopped');
  });

  it('deletes only Pod and Service for desired Deleted and actual deletion', () => {
    const desired = makeComputer({ spec: { ...makeComputer().spec!, desiredState: 'Deleted' } });
    const desiredResult = reconcile(makeObservedState({ computer: desired, pod: ownedPod(), service: ownedService() }));
    expect(desiredResult.actions.map((action) => action.kind)).toEqual(['delete-pod', 'delete-service', 'patch-status']);

    const deleting = makeComputer({
      metadata: { ...makeComputer().metadata, deletionTimestamp: new Date('2026-01-02T00:00:00Z') },
    });
    const deletingResult = reconcile(makeObservedState({ computer: deleting, pod: ownedPod(), service: ownedService() }));
    expect(deletingResult.actions.map((action) => action.kind)).toEqual(['delete-pod', 'delete-service', 'patch-status']);
    expect(deletingResult.actions.some((action) => action.kind === 'remove-finalizer')).toBe(false);

    const gone = reconcile(makeObservedState({ computer: deleting }));
    expect(gone.actions).toEqual([{ kind: 'remove-finalizer' }]);
  });

  it('recreates a killed Pod against the same dirty and unpushed Project data', async () => {
    const client = new FakeK8sClient();
    const projectActions = reconcileProject(makeObservedProjectState()).actions;
    const createPvc = projectActions.find((action) => action.kind === 'create-pvc');
    if (createPvc?.kind !== 'create-pvc') throw new Error('expected PVC');
    await client.createProjectPvc(createPvc.pvc);
    const pvc = client.pvcs.get('test-ns/project-project-uid-1')!;
    pvc.data = {
      '.git': 'gitdir: /home/cua/.mausbot/git/worktrees/worktree-one',
      'dirty.txt': 'not committed',
      '.git/refs/heads/task-one': 'unpushed-commit',
    };
    client.calls = [];

    const initial = reconcile(makeObservedState());
    await applyComputer(client, initial.actions);
    const firstPod = client.pods.get('test-ns/computer-computer-uid-1')!;
    await client.deletePod(firstPod.name, firstPod.namespace);
    expect(pvc.data['dirty.txt']).toBe('not committed');
    expect(pvc.data['.git/refs/heads/task-one']).toBe('unpushed-commit');

    const recreated = reconcile(makeObservedState({ service: ownedService() }));
    await applyComputer(client, recreated.actions);
    const secondPod = client.pods.get('test-ns/computer-computer-uid-1')!;
    expect(secondPod.digest).toBe(firstPod.digest);
    expect(secondPod.commonGitSubPath).toBe(firstPod.commonGitSubPath);
    expect(secondPod.worktreeSubPath).toBe(firstPod.worktreeSubPath);
    expect(pvc.data).toEqual({
      '.git': 'gitdir: /home/cua/.mausbot/git/worktrees/worktree-one',
      'dirty.txt': 'not committed',
      '.git/refs/heads/task-one': 'unpushed-commit',
    });
    expect(client.calls.filter((call) => call.kind.includes('pvc'))).toEqual([]);
  });

  it('recreates the Pod when the class image digest drifts', () => {
    const changed = makeClass({ spec: { ...makeClass().spec!, image: IMAGE.replace(/a{64}/, 'b'.repeat(64)) } });
    const result = reconcile(makeObservedState({ computerClass: changed, pod: ownedPod(), service: ownedService() }));
    expect(result.actions.map((action) => action.kind)).toEqual(['delete-pod', 'patch-status']);
    expect(lastStatus(result.actions)?.conditions[0].reason).toBe('PodSpecDrift');
  });
});

describe('single writer and immutable identity', () => {
  it('refuses the second writer deterministically and removes only its children', () => {
    const older = makeComputer({
      metadata: { ...makeComputer().metadata, name: 'older', uid: 'older-uid', creationTimestamp: new Date('2025-12-31T23:00:00Z') },
    });
    const result = reconcile(makeObservedState({ peers: [older], pod: ownedPod(), service: ownedService() }));
    expect(result.actions.map((action) => action.kind)).toEqual(['delete-pod', 'delete-service', 'patch-status']);
    expect(lastStatus(result.actions)?.conditions[0].reason).toBe('WriterConflict');
  });

  it('allows the oldest writer and ignores stopped or deleting peers', () => {
    const stopped = makeComputer({
      metadata: { ...makeComputer().metadata, name: 'older', uid: 'older-uid', creationTimestamp: new Date('2025-12-31T23:00:00Z') },
      spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
    });
    const result = reconcile(makeObservedState({ peers: [stopped] }));
    expect(result.actions.some((action) => action.kind === 'create-pod')).toBe(true);
  });

  it('rejects every immutable identity update in pure validation', () => {
    const before = makeComputer();
    for (const field of ['projectRef', 'user', 'task', 'worktree', 'subPath', 'commonGitSubPath'] as const) {
      const after = makeComputer({ spec: { ...before.spec!, [field]: `${before.spec![field]}-changed` } });
      expect(validateComputerUpdate(before, after)).toEqual([`spec.${field} is immutable`]);
    }
  });

  it('fails closed and stops children if an immutable update bypasses CRD validation', () => {
    const before = makeComputer();
    const computer = makeComputer({
      spec: { ...before.spec!, projectRef: 'another-project' },
      status: { phase: 'Ready', identity: computerIdentity(before.spec!), conditions: [] },
    });
    const result = reconcile(makeObservedState({ computer, pod: ownedPod(), service: ownedService() }));
    expect(result.actions.map((action) => action.kind)).toEqual(['delete-pod', 'delete-service', 'patch-status']);
    expect(lastStatus(result.actions)?.conditions[0].reason).toBe('ImmutableFieldChanged');
  });

  it('rejects traversal, cross-user paths and whole-PVC mounts', () => {
    const spec = makeComputer().spec!;
    for (const candidate of [
      { ...spec, subPath: '/users/user-one/tasks/task-one/worktree-one' },
      { ...spec, subPath: 'users/user-one/tasks/task-one/../../other' },
      { ...spec, subPath: worktreeSubPath('user-two', 'task-one', 'worktree-one') },
      { ...spec, commonGitSubPath: '.' },
      { ...spec, commonGitSubPath: commonGitSubPath('user-two') },
    ]) {
      expect(validateComputerSpec(candidate)).not.toEqual([]);
    }
  });
});

describe('fail-closed child ownership', () => {
  it.each([
    ['foreign', [{ ...computerOwner(), uid: 'other-uid' }], 'OwnerConflict'],
    ['unowned', [], 'OwnerConflict'],
    ['ambiguous', [computerOwner(), { ...computerOwner(), uid: 'other-uid' }], 'AmbiguousOwner'],
  ])('does not mutate a %s Pod', (_label, ownerReferences, reason) => {
    const result = reconcile(makeObservedState({ pod: ownedPod({ ownerReferences }), service: ownedService() }));
    expect(result.actions.some((action) => action.kind === 'delete-pod' || action.kind === 'create-pod')).toBe(false);
    expect(lastStatus(result.actions)?.conditions[0].reason).toBe(reason);
  });

  it('does not mount foreign, unowned or ambiguous Project storage', () => {
    for (const ownerReferences of [
      [{ ...projectOwner(), uid: 'other-project' }],
      [],
      [projectOwner(), { ...projectOwner(), uid: 'other-project' }],
    ]) {
      const result = reconcile(makeObservedState({ projectPvc: boundProjectPvc({ ownerReferences }) }));
      expect(result.actions.some((action) => action.kind === 'create-pod')).toBe(false);
      expect(lastStatus(result.actions)?.phase).toBe('Failed');
    }
  });

  it('quarantines foreign children during actual Computer deletion', () => {
    const computer = makeComputer({
      metadata: { ...makeComputer().metadata, deletionTimestamp: new Date('2026-01-02T00:00:00Z') },
    });
    const result = reconcile(makeObservedState({ computer, pod: ownedPod({ ownerReferences: [] }) }));
    expect(result.actions.some((action) => action.kind === 'delete-pod')).toBe(false);
    expect(result.actions.some((action) => action.kind === 'remove-finalizer')).toBe(false);
    expect(lastStatus(result.actions)?.phase).toBe('Terminating');
  });
});

describe('idle stop', () => {
  it('does not stop before 60 minutes', () => {
    const computer = makeComputer({ status: { phase: 'Ready', lastActivityAt: '2026-01-01T00:00:00Z', conditions: [] } });
    const result = reconcile(makeObservedState({ computer, nowMs: Date.parse('2026-01-01T00:59:59.999Z') }));
    expect(result.actions.some((action) => action.kind === 'stop-computer')).toBe(false);
  });

  it('patches Stopped and deletes only the Pod at exactly 60 minutes', () => {
    const computer = makeComputer({ status: { phase: 'Ready', lastActivityAt: '2026-01-01T00:00:00Z', conditions: [] } });
    const result = reconcile(makeObservedState({
      computer,
      nowMs: Date.parse('2026-01-01T01:00:00Z'),
      pod: ownedPod(),
      service: ownedService(),
    }));
    expect(result.actions.map((action) => action.kind)).toEqual(['stop-computer', 'delete-pod', 'patch-status']);
    expect(lastStatus(result.actions)?.conditions[0].reason).toBe('IdleTimeout');
  });

  it('never treats creation time as activity when the activity API has not written a signal', () => {
    const result = reconcile(makeObservedState({
      nowMs: Date.parse('2026-01-02T00:00:00Z'),
      pod: ownedPod(),
      service: ownedService(),
    }));
    expect(result.actions.some((action) => action.kind === 'stop-computer')).toBe(false);
    expect(lastStatus(result.actions)?.phase).toBe('Ready');
  });

  it('uses the authenticated API activity annotation without falling back to creation time', () => {
    const computer = makeComputer({
      metadata: {
        ...makeComputer().metadata,
        annotations: { 'mausbot.io/authenticated-activity-at': '2026-01-01T00:45:00Z' },
      },
    });
    const result = reconcile(makeObservedState({ computer, nowMs: Date.parse('2026-01-01T01:30:00Z') }));
    expect(result.actions.some((action) => action.kind === 'stop-computer')).toBe(false);
    expect(lastStatus(result.actions)?.lastActivityAt).toBe('2026-01-01T00:45:00Z');
  });

  it('uses lastActivityAt instead of creation time', () => {
    const computer = makeComputer({
      status: { phase: 'Ready', lastActivityAt: '2026-01-01T00:45:00Z', conditions: [] },
    });
    const result = reconcile(makeObservedState({ computer, nowMs: Date.parse('2026-01-01T01:30:00Z') }));
    expect(result.actions.some((action) => action.kind === 'stop-computer')).toBe(false);
  });
});
