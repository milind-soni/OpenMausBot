import { describe, expect, it } from 'vitest';
import { reconcileProject, type ProjectAction } from '../src/project-reconciler.js';
import { PROJECT_FINALIZER } from '../src/types.js';
import { boundProjectPvc, makeObservedProjectState, makeProject, projectOwner } from './helpers.js';
import { FakeK8sClient } from './fake-client.js';

async function apply(client: FakeK8sClient, actions: ProjectAction[], namespace = 'test-ns', name = 'project-one'): Promise<void> {
  for (const action of actions) {
    switch (action.kind) {
      case 'create-pvc': await client.createProjectPvc(action.pvc); break;
      case 'detach-pvc-owner-ref': await client.detachProjectPvcOwnerRef(`project-project-uid-1`, namespace, action.ownerRef); break;
      case 'patch-status': await client.patchProjectStatus(name, namespace, action.status); break;
      case 'add-finalizer': await client.addProjectFinalizer(name, namespace); break;
      case 'remove-finalizer': await client.removeProjectFinalizer(name, namespace); break;
    }
  }
}

describe('Project storage reconciliation', () => {
  it('creates exactly one Project-owned RWX PVC and uses the Project finalizer', async () => {
    const client = new FakeK8sClient();
    const state = makeObservedProjectState({
      project: makeProject({ metadata: { ...makeProject().metadata, finalizers: [] } }),
    });
    const result = reconcileProject(state);
    await apply(client, result.actions);

    expect(result.actions.map((action) => action.kind)).toEqual(['add-finalizer', 'create-pvc', 'patch-status']);
    expect(client.pvcs.size).toBe(1);
    const pvc = client.pvcs.get('test-ns/project-project-uid-1')!;
    expect(pvc.accessModes).toEqual(['ReadWriteMany']);
    expect(pvc.ownerRef).toMatchObject({ kind: 'Project', uid: 'project-uid-1', controller: true });
    expect(client.finalizers.get('test-ns/project-one')).toEqual([PROJECT_FINALIZER]);

    const repeat = reconcileProject(makeObservedProjectState({ pvc: boundProjectPvc() }));
    expect(repeat.actions.some((action) => action.kind === 'create-pvc')).toBe(false);
  });

  it.each([
    ['foreign', [{ ...projectOwner(), uid: 'another-project' }], 'OwnerConflict'],
    ['unowned', [], 'OwnerConflict'],
    ['ambiguous', [projectOwner(), { ...projectOwner(), uid: 'another-project' }], 'AmbiguousOwner'],
  ])('fails closed for a %s PVC', (_label, ownerReferences, reason) => {
    const result = reconcileProject(makeObservedProjectState({
      pvc: boundProjectPvc({ ownerReferences }),
    }));
    expect(result.actions.some((action) => action.kind === 'create-pvc')).toBe(false);
    expect(result.actions.some((action) => action.kind === 'detach-pvc-owner-ref')).toBe(false);
    expect(result.actions[0]).toMatchObject({ kind: 'patch-status', status: { phase: 'Failed', conditions: [{ reason }] } });
  });

  it('quarantines an owned claim that is not RWX', () => {
    const result = reconcileProject(makeObservedProjectState({
      pvc: boundProjectPvc({ accessModes: ['ReadWriteOnce'] }),
    }));
    expect(result.actions[0]).toMatchObject({ kind: 'patch-status', status: { phase: 'Failed', conditions: [{ reason: 'StorageConflict' }] } });
  });

  it('retains PVC and PV under a Delete storage class when Project is deleted', async () => {
    const client = new FakeK8sClient();
    await apply(client, reconcileProject(makeObservedProjectState()).actions);
    const pvc = client.pvcs.get('test-ns/project-project-uid-1')!;
    pvc.data = {
      'users/user-one/common-git/refs/heads/task': 'unpushed-commit',
      'users/user-one/tasks/task-one/worktree-one/dirty.txt': 'dirty',
    };
    pvc.storageClassReclaimPolicy = 'Delete';

    const deleting = makeProject({
      metadata: { ...makeProject().metadata, deletionTimestamp: new Date('2026-01-02T00:00:00Z') },
    });
    const first = reconcileProject({ project: deleting, pvc: boundProjectPvc() });
    expect(first.actions.map((action) => action.kind)).toEqual(['detach-pvc-owner-ref', 'patch-status']);
    expect(first.actions.some((action) => action.kind === 'create-pvc')).toBe(false);
    await apply(client, first.actions);

    const retainingStatus = first.actions.find((action) => action.kind === 'patch-status');
    if (retainingStatus?.kind !== 'patch-status') throw new Error('expected retention status');
    const retainedDeleting = { ...deleting, status: retainingStatus.status };
    const second = reconcileProject({
      project: retainedDeleting,
      pvc: boundProjectPvc({ ownerReferences: [] }),
    });
    await apply(client, second.actions);
    expect(second.actions).toEqual([{ kind: 'remove-finalizer' }]);
    expect(client.pvcs.get('test-ns/project-project-uid-1')?.data).toEqual(pvc.data);
    expect(client.pvcs.get('test-ns/project-project-uid-1')?.pvExists).toBe(true);
    expect(client.calls.some((call) => call.kind === 'delete-pvc')).toBe(false);
  });

  it('keeps the finalizer and quarantines ambiguous storage during deletion', () => {
    const project = makeProject({
      metadata: { ...makeProject().metadata, deletionTimestamp: new Date('2026-01-02T00:00:00Z') },
    });
    const result = reconcileProject({
      project,
      pvc: boundProjectPvc({ ownerReferences: [projectOwner(), { ...projectOwner(), uid: 'other' }] }),
    });
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ kind: 'patch-status', status: { phase: 'Failed', conditions: [{ reason: 'AmbiguousOwner' }] } });
  });
});
