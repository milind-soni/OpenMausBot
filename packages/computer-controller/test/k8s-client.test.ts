import { describe, expect, it, vi } from 'vitest';
import { LiveK8sClient } from '../src/k8s-client.js';
import type { PodSpec } from '../src/reconciler.js';
import type { ProjectPvcSpec } from '../src/project-reconciler.js';
import { COMMON_GIT_MOUNT_PATH, PROJECT_WORKSPACE_ROOT, WORKTREE_MOUNT_PATH } from '../src/types.js';

function fixture() {
  const core = {
    createNamespacedPersistentVolumeClaim: vi.fn(async (_arg: any) => ({})),
    readNamespacedPersistentVolumeClaim: vi.fn(async () => ({ metadata: { ownerReferences: [{ uid: 'project-uid-1' }, { uid: 'other' }] } })),
    patchNamespacedPersistentVolumeClaim: vi.fn(async (_arg: any) => ({})),
    createNamespacedPod: vi.fn(async (_arg: any) => ({})),
    createNamespacedService: vi.fn(async () => ({})),
    createNamespacedServiceAccount: vi.fn(async (_arg: any) => ({})),
    deleteNamespacedPod: vi.fn(async () => ({})),
    deleteNamespacedService: vi.fn(async () => ({})),
  };
  const custom = {
    getNamespacedCustomObject: vi.fn(async () => ({ metadata: { finalizers: ['other/finalizer'] } })),
    patchNamespacedCustomObject: vi.fn(async (_arg: any) => ({})),
    patchNamespacedCustomObjectStatus: vi.fn(async () => ({})),
  };
  const rbac = {
    createNamespacedRole: vi.fn(async (_arg: any) => ({})),
    createNamespacedRoleBinding: vi.fn(async (_arg: any) => ({})),
  };
  let calls = 0;
  const kc = { makeApiClient: vi.fn(() => (++calls === 1 ? core : calls === 2 ? custom : rbac)) };
  return { core, custom, rbac, client: new LiveK8sClient(kc as never, 'test-ns') };
}

const projectPvc: ProjectPvcSpec = {
  name: 'project-project-uid-1',
  namespace: 'test-ns',
  size: '50Gi',
  storageClassName: 'efs-shared-system-team',
  accessModes: ['ReadWriteMany'],
  labels: {},
  ownerRef: {
    apiVersion: 'mausbot.io/v1alpha1', kind: 'Project', name: 'project-one', uid: 'project-uid-1', controller: true, blockOwnerDeletion: true,
  },
};

const pod: PodSpec = {
  name: 'computer-computer-uid-1',
  namespace: 'test-ns',
  image: 'ghcr.io/openmausbot/desktop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  claimName: 'project-project-uid-1',
  commonGitSubPath: 'users/user-one/common-git',
  worktreeSubPath: 'users/user-one/tasks/task-one/worktree-one',
  commonGitMountPath: COMMON_GIT_MOUNT_PATH,
  worktreeMountPath: WORKTREE_MOUNT_PATH,
  digest: 'digest-one',
  labels: {},
  ownerRef: {
    apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', name: 'computer-one', uid: 'computer-uid-1', controller: true, blockOwnerDeletion: true,
  },
  gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  activityServiceAccountName: 'computer-activity-computer-uid-1',
};

describe('LiveK8sClient Project and Pod mapping', () => {
  it('creates an RWX Project PVC owned by Project', async () => {
    const { core, client } = fixture();
    await client.createProjectPvc(projectPvc);
    const body = core.createNamespacedPersistentVolumeClaim.mock.calls[0][0].body as any;
    expect(body.spec.accessModes).toEqual(['ReadWriteMany']);
    expect(body.spec.storageClassName).toBe('efs-shared-system-team');
    expect(body.metadata.ownerReferences[0]).toMatchObject({ kind: 'Project', uid: 'project-uid-1' });
  });

  it('detaches only the Project owner reference to retain storage', async () => {
    const { core, client } = fixture();
    await client.detachProjectPvcOwnerRef(projectPvc.name, projectPvc.namespace, projectPvc.ownerRef);
    const patch = core.patchNamespacedPersistentVolumeClaim.mock.calls[0][0].body as any;
    expect(patch[0].value).toEqual([{ uid: 'other' }]);
  });

  it('mounts only the same-user scoped subPaths and records the Pod digest', async () => {
    const { core, client } = fixture();
    await client.createPod(pod);
    const body = core.createNamespacedPod.mock.calls[0][0].body as any;
    expect(body.metadata.annotations['mausbot.io/pod-spec-digest']).toBe('digest-one');
    expect(body.spec.volumes).toEqual([{ name: 'project', persistentVolumeClaim: { claimName: pod.claimName } }]);
    expect(body.spec.containers[0].volumeMounts).toEqual([
      { name: 'project', mountPath: COMMON_GIT_MOUNT_PATH, subPath: pod.commonGitSubPath },
      { name: 'project', mountPath: WORKTREE_MOUNT_PATH, subPath: pod.worktreeSubPath },
      { name: 'project', mountPath: `${PROJECT_WORKSPACE_ROOT}/${pod.commonGitSubPath}`, subPath: pod.commonGitSubPath },
    ]);
    expect(body.spec.containers[0].volumeMounts).toHaveLength(3);
    expect(body.spec.containers[0].volumeMounts.every((mount: { mountPath: string }) => !mount.mountPath.includes('user-two'))).toBe(true);
    expect(body.spec.containers[0].volumeMounts.every((mount: { subPath?: string }) => mount.subPath)).toBe(true);
    expect(body.spec.automountServiceAccountToken).toBe(true);
    expect(body.spec.serviceAccountName).toBe('computer-activity-computer-uid-1');
    expect(body.spec.containers[0].env).toEqual(expect.arrayContaining([
      { name: 'OMB_PROJECT_COMPUTER_NAME', value: 'computer-one' },
      { name: 'OMB_PROJECT_COMPUTER_NAMESPACE', value: 'test-ns' },
    ]));
  });

  it('binds each activity ServiceAccount to only its own Computer status', async () => {
    const { core, rbac, client } = fixture();
    await client.createActivityIdentity({
      serviceAccountName: 'computer-activity-uid',
      roleName: 'computer-activity-uid',
      roleBindingName: 'computer-activity-uid',
      computerName: 'computer-one',
      namespace: 'test-ns',
      ownerRef: pod.ownerRef,
    });
    expect(core.createNamespacedServiceAccount.mock.calls[0][0].body.metadata.name).toBe('computer-activity-uid');
    expect(rbac.createNamespacedRole.mock.calls[0][0].body.rules).toEqual([{
      apiGroups: ['mausbot.io'], resources: ['computers/status'], resourceNames: ['computer-one'], verbs: ['patch'],
    }]);
    expect(rbac.createNamespacedRoleBinding.mock.calls[0][0].body.subjects).toEqual([
      { kind: 'ServiceAccount', name: 'computer-activity-uid', namespace: 'test-ns' },
    ]);
    const rules = rbac.createNamespacedRole.mock.calls[0][0].body.rules as Array<{ resources: string[]; verbs: string[]; resourceNames?: string[] }>;
    const allows = (name: string) => rules.some(rule => rule.resources.includes('computers/status') && rule.verbs.includes('patch') && rule.resourceNames?.includes(name));
    expect(allows('computer-one')).toBe(true);
    expect(allows('computer-two-second-user')).toBe(false);
  });

  it('uses separate Project and Computer finalizers and idle stop patches', async () => {
    const { custom, client } = fixture();
    await client.addProjectFinalizer('project-one', 'test-ns');
    expect(custom.patchNamespacedCustomObject.mock.calls[0][0]).toMatchObject({
      plural: 'projects',
      body: [{ op: 'add', path: '/metadata/finalizers', value: ['other/finalizer', 'mausbot.io/project-storage'] }],
    });
    await client.stopComputer('computer-one', 'test-ns');
    expect(custom.patchNamespacedCustomObject.mock.calls[1][0]).toMatchObject({
      plural: 'computers',
      body: [{ op: 'replace', path: '/spec/desiredState', value: 'Stopped' }],
    });
  });
});
